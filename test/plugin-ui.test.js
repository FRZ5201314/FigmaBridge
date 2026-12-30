import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { openUi } from "../scripts/panel-vm.js";
import { ASSET_TRANSFER } from "../src/package-json.js";
import { AssetReceiver } from "../src/asset-receiver.js";

const plugin = new URL("../dist/", import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL("manifest.json", plugin)));

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("connected panel reports older and unversioned services, clears on reconnect and keeps manual access",async()=>{
  for (const older of ["0.1.0",undefined]) {
    let serviceVersion=older;
    const ui=openUi(async url=>url.includes("/poll") ? new Promise(()=>{}) :
      {ok:true,json:async()=>({serviceVersion})});
    const post=pluginMessage=>ui.window.onmessage({data:{pluginMessage}});
    post({type:"preferences",value:{lang:"en"}});
    post({type:"file-info",pluginVersion:"0.1.0+test",index:{fileId:"f",pages:[{pageId:"p",sourceId:"page"}],currentPageId:"p"}});
    ui.restore();
    await flush();
    const notice=ui.element("bridgeVersionNote");
    assert.equal(notice.hidden,false);
    assert.match(notice.textContent,/different builds/);
    assert.equal(ui.messages.some(m=>m.type==="mini" && m.active),false);
    assert.equal(ui.element("bridgeDisconnect").disabled,false);
    post({type:"preferences",value:{lang:"zh"}});
    assert.match(notice.textContent,/版本不一致/);
    ui.element("bridgeDisconnect").click();
    assert.equal(notice.hidden,true);
    serviceVersion="0.1.0+test";
    ui.element("bridgeConnect").click();
    await flush();
    assert.equal(ui.element("bridgeDisconnect").disabled,false);
    assert.equal(notice.hidden,true);
    ui.element("bridgeDisconnect").click();
  }
});

test("inspection filters locally, paginates, preserves zero and discards responses from an old selection",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("local only"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  const selection={type:"selection",ok:true,id:"x",name:"Example",nodeType:"FRAME"};
  post(selection);
  el("inspect").onclick();
  const start=messages.at(-1);
  assert.equal(start.type,"inspect-selection");
  assert.equal(start.nodeId,"x");
  assert.equal(el("actions").hidden,true);
  const result={...start,type:"inspection",report:{count:500,truncated:true,
    runs:Array.from({length:25},(_,i)=>({name:"Title",text:"<b>"+i+"</b>",start:i,end:i+1})),
    variables:[{name:"Opacity",value:0,layer:"Card",mode:"Night"}],styles:[],issues:[]}};
  post(result);
  assert.match(el("inspectSummary").textContent,/500/);
  assert.equal(el("inspectRows").children.length,24);
  el("inspectNext").onclick();
  assert.match(el("inspectRows").textContent,/<b>24<\/b>/);
  el("inspectFilter").value=">19<";
  el("inspectFilter").oninput();
  assert.equal(el("inspectRows").children.length,1);
  assert.equal(el("inspectPager").hidden,true);
  el("inspectTabs").children[1].onclick();
  assert.match(el("inspectRows").textContent,/Opacity0Card · Night/);
  el("inspectRefresh").onclick();
  const retry=messages.at(-1);
  post(result);
  assert.equal(el("inspectRows").textContent,"");
  post({...retry,type:"inspection",error:"busy"});
  assert.match(el("inspectSummary").textContent,/busy/);
  post({...selection,id:"y"});
  post({...result,request:retry.request});
  assert.equal(el("inspection").hidden,true);
  assert.equal(el("actions").hidden,false);
  assert.equal(el("inspectRows").textContent,"");
  el("inspect").onclick();
  post({...selection,id:"y",invalidateReport:true});
  assert.equal(el("inspection").hidden,true);
  assert.ok(!messages.some(m=>["allow-edit","allow-export","agent-command","export-package"].includes(m.type)));
});

test("inspection layer batches use separate controls from result pages and refresh resets the cursor",()=>{
  const {window,messages,element:el}=openUi();
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"selection",ok:true,id:"x",name:"Card"});
  el("inspect").onclick();
  const start=messages.at(-1);
  const report={count:500,truncated:true,offset:0,variables:[],styles:[],runs:[],issues:[]};
  post({...start,type:"inspection",report});
  assert.equal(el("inspectBatches").hidden,false);
  assert.equal(el("batchEarlier").disabled,true);
  assert.equal(el("inspectPager").hidden,true);
  el("inspectFilter").value="old";
  el("batchLater").onclick();
  const second=messages.at(-1);
  assert.equal(second.previousRequest,start.request);
  assert.equal(second.direction,1);
  assert.equal(el("inspectFilter").value,"");
  post({...second,type:"inspection",report:{...report,count:42,offset:500,truncated:false}});
  assert.match(el("batchRange").textContent,/501–542/);
  assert.equal(el("batchLater").disabled,true);
  assert.equal(el("batchEarlier").disabled,false);
  el("batchEarlier").onclick();
  const earlier=messages.at(-1);
  assert.equal(earlier.direction,-1);
  post({...earlier,type:"inspection",error:"changed"});
  assert.equal(el("inspectBatches").hidden,true);
  assert.match(el("inspectSummary").textContent,/Refresh/);
  el("inspectRefresh").onclick();
  assert.equal(messages.at(-1).previousRequest,undefined);
});

test("comparison requests only its visible variable row and never reopens after refresh or collapse",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("local only"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"selection",ok:true,id:"node",name:"Card"});
  el("inspect").onclick();
  const report={count:1,styles:[],runs:[],issues:[],variables:[
    {name:"Ink",collection:"Brand",kind:"COLOR",compareRow:0,unresolved:true},
    {name:"Opacity",collection:"Spacing",compareRow:1,value:0}]};
  post({...messages.at(-1),type:"inspection",report});
  el("inspectFilter").value="spacing";
  el("inspectFilter").oninput();
  const article=el("inspectRows").children[0], button=article.children[0].children.at(-1);
  button.onclick();
  const request=messages.at(-1);
  assert.equal(request.type,"inspect-modes");
  assert.equal(request.row,1);
  const result={...request,type:"inspection-modes",modes:[
    {name:"Day",current:true,path:[],value:0},
    {name:"Night",path:[{name:"<b>alias</b>",collection:"Base",mode:"Main"}],error:"cycle"}]};
  post({...result,request:request.request+1});
  assert.ok(!article.textContent.includes("Day"));
  post(result);
  assert.match(article.textContent,/Day · Current0/);
  assert.match(article.textContent,/<b>alias<\/b>.*Alias cycle/);
  button.onclick();
  post(result);
  assert.ok(!article.textContent.includes("Day"));
  button.onclick();
  el("inspectRefresh").onclick();
  post(result);
  assert.equal(el("inspectRows").textContent,"");
});

test("a result larger than the registered body limit sends a bounded error instead of the package",async()=>{
  const requests=[];
  let first=true;
  const ui=openUi(async(url,options)=>{
    if (url.includes("/poll")) {
      if (!first) return new Promise(()=>{});
      first=false;
      return {status:200,json:async()=>({command:{type:"export-screen",requestId:"r1"}})};
    }
    requests.push({url,options});
    return {ok:true,json:async()=>({maxBodyBytes:512})};
  });
  ui.restore();
  await flush();
  ui.window.onmessage({data:{pluginMessage:{type:"agent-result",requestId:"r1",ok:true,
    result:{package:{assets:[{dataBase64:"x".repeat(800)}]}}}}});
  await flush();
  const {url,options}=requests.at(-1);
  assert.equal(new URL(url).searchParams.get("requestId"),"r1");
  assert.equal(options.headers.Authorization,"Bearer local-test");
  assert.equal(JSON.parse(options.body).ok,false);
  assert.ok(options.body.length<512 && !options.body.includes("base64"));
});

test("creation review shows the exact hierarchy, literal text, layout and scoped approval",()=>{
  const {window,messages,element:el}=openUi();
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  const plan={planId:"create",nodeName:"Test",nodeId:"11:2",childCount:3,width:400,height:300,
    expiresAt:Date.now()+120000,layers:[
      {name:"Card",type:"FRAME",x:12,y:7,width:240,height:110,layout:"VERTICAL",gap:5,padding:6,radius:9},
      {name:"Title",type:"TEXT",parent:0,x:6,y:6,width:180,height:24,text:"<b>Hello</b>\nOpen",
        fontFamily:"Inter",fontStyle:"Bold",fontSize:14,fill:"#FF22CC"}]};
  post({type:"create-review",plan});
  assert.equal(el("review").hidden,false);
  assert.equal(el("allowEdit").disabled,true);
  for (const part of ["Test","11:2","VERTICAL","(12, 7)","240 × 110","#0","(6, 6)","#FF22CC","Inter","Bold","14 px","<b>Hello</b>\\nOpen"])
    assert.ok(el("changes").textContent.includes(part),part);
  post({type:"batch-approved",planId:plan.planId});
  post({type:"create-review",plan:null,planId:"stale"});
  assert.equal(el("approveBatch").hidden,false);
  el("approveBatch").onclick();
  assert.deepEqual({...messages.at(-1)},{type:"review-create",planId:"create",approved:true});
  post({type:"create-approved",planId:"create"});
  assert.equal(el("approveBatch").hidden,true);
  el("dismissBatch").onclick();
  assert.deepEqual({...messages.at(-1)},{type:"review-create",planId:"create",approved:false});
  post({type:"create-review",plan:null,planId:"create"});
  assert.equal(el("review").hidden,true);
  assert.equal(el("allowEdit").disabled,false);
});

test("batch preview shows literal values and cannot approve a different plan",()=>{
  const {window,messages,element:el}=openUi();
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  const plan={planId:"batch",expiresAt:Date.now()+120000,changes:[
    {nodeId:"1",nodeName:"Old",field:"name",before:"Old",after:"New"},
    {nodeId:"2",nodeName:"Text",field:"characters",before:"Was",after:"<b>literal</b>"}]};
  post({type:"selection",ok:false,count:2});
  assert.equal(el("allowEdit").disabled,true);
  post({type:"batch-review",plan});
  assert.equal(el("review").hidden,false);
  assert.match(el("changes").textContent,/<b>literal/);
  post({type:"batch-approved",planId:"old"});
  assert.equal(el("approveBatch").hidden,false);
  el("approveBatch").onclick();
  assert.equal(messages.at(-1).approved,true);
  assert.equal(messages.at(-1).planId,"batch");
  post({type:"batch-approved",planId:"batch"});
  assert.equal(el("approveBatch").hidden,true);
  el("dismissBatch").onclick();
  assert.equal(messages.at(-1).approved,false);
  post({type:"batch-review",plan:null});
  assert.equal(el("changes").textContent,"");
  assert.equal(el("review").hidden,true);
});

test("mini waits for connection and page identity, respects explicit expansion across restarts", async () => {
  const open = () => openUi(async url => url.includes("/poll") ? new Promise(()=>{}) : {ok:true});
  const post = (ui,pluginMessage) => ui.window.onmessage({data:{pluginMessage}});
  const info = {type:"file-info",index:{fileId:"f",pages:[{pageId:"p",sourceId:"page"}],currentPageId:"p"}};
  const modes = ui => ui.messages.filter(m=>m.type==="mini").map(m=>m.active);
  const ui = open();
  post(ui,{type:"preferences",value:{lang:"zh",mini:false}});
  post(ui,{type:"file-info",index:{pages:[]}});
  ui.restore();
  await flush();
  assert.deepEqual(modes(ui),[]);
  assert.equal(ui.element("mini").hidden,true);
  post(ui,info);
  assert.deepEqual(modes(ui),[true]);
  assert.equal(ui.element("mini").textContent,"展开面板");
  ui.element("mini").onclick();
  const value = ui.messages.at(-1).value;
  assert.equal(value.windowMode,"full");
  assert.equal(ui.element("mini").textContent,"迷你窗");
  post(ui,info);
  assert.deepEqual(modes(ui),[true,false]);
  const again = open();
  post(again,info);
  post(again,{type:"preferences",value});
  again.restore();
  await flush();
  assert.deepEqual(modes(again),[]);
  again.element("mini").onclick();
  const last = open();
  post(last,info);
  post(last,{type:"preferences",value:again.messages.at(-1).value});
  assert.deepEqual(modes(last),[]);
  last.restore();
  await flush();
  assert.deepEqual(modes(last),[true]);
});

test("mini and full share one export and a fresh job clears the previous result timer",async()=>{
  const ui=openUi(async url=>url.includes("/poll")?new Promise(()=>{}):{ok:true});
  const el=ui.element, post=pluginMessage=>ui.window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"zh"}});
  post({type:"file-info",index:{fileId:"f",currentPageId:"p",pages:[{pageId:"p",sourceId:"page"}]}});
  post({type:"selection",ok:true,id:"1",nodeType:"FRAME",name:"Card"});
  ui.restore();
  await flush();
  el("mini").onclick();
  el("export").click();
  const {requestId}=ui.messages.at(-1);
  post({type:"progress",requestId,value:0.3,pngBytes:1024,assets:1});
  el("mini").onclick();
  assert.equal(el("mini").textContent,"展开面板");
  assert.equal(el("home")["data-export"],"active");
  assert.match(el("exportStats").textContent,/30%.*1 KiB/);
  el("cancelExport").onclick();
  assert.equal(ui.messages.at(-1).requestId,requestId);
  post({type:"error",requestId,cancelled:true});
  assert.equal(el("home")["data-export"],"result");
  assert.match(el("status").textContent,/已取消/);
  const timer=[...ui.timers].at(-1);
  assert.equal(typeof timer,"function");
  el("mini").onclick();
  el("export").click();
  const retry=ui.messages.at(-1).requestId;
  assert.ok(!ui.timers.has(timer));
  assert.equal(el("home")["data-export"],"active");
  el("mini").onclick();
  post({type:"error",requestId:retry,message:"failed"});
  assert.equal(ui.messages.filter(m=>m.type==="export-package").length,2);
  [...ui.timers].at(-1)();
  assert.equal(el("home")["data-export"],undefined);
  assert.equal(el("status").textContent,"failed");
  assert.equal(el("pageCode").textContent,"page");
});

test("mini follows current page, remembers favorites, copies selections and falls back without clipboard",async()=>{
  const {window,messages,element} = openUi();
  const post = pluginMessage => window.onmessage({data:{pluginMessage}});
  const pages = ["a","b"].map(id=>({pageId:id,pageName:id,sourceId:"id-"+id}));
  const change = currentPageId => post({type:"file-info",fileKey:"key",canRotate:true,
    index:{pages,currentPageId,fileId:"f",fileKey:"key"}});
  change("a");
  post({type:"preferences", value:{recent:[],stars:[],mini:false}});
  assert.equal(messages.at(-1).value.recent[0],"id-a");
  element("mini").onclick();
  element("favorite").onclick();
  assert.equal(messages.at(-1).value.stars[0],"id-a");
  change("b");
  assert.deepEqual(Array.from(messages.at(-1).value.recent),["id-b","id-a"]);
  assert.equal(element("pageCode").textContent,"id-b");
  await element("copyPage").onclick();
  assert.equal(element("fallback").hidden,false);
  assert.equal(element("fallback").value,"id-b");
  window.copyAllowed=true;
  await element("copyPage").onclick();
  assert.equal(messages.at(-1).value.recent[0],"id-b");
  post({type:"node-ids",ids:["one","two"]});
  await element("copyNodes").onclick();
  assert.equal(element("fallback").value,"one\ntwo");
  element("rotate").onclick();
  assert.equal(messages.some(m=>m.type==="id-enable"),false);
  element("agree").onclick();
  assert.equal(messages.at(-1).previous,"key");
});


test("manual paste accepts CLI pairing without clipboard permissions", () => {
  const ui = openUi();
  let intercepted = false;
  ui.element("bridgeToken").paste({clipboardData:{getData:()=>"45814\r\nlocal-test"},preventDefault(){intercepted=true;}});
  assert.equal(intercepted,true);
  assert.equal(ui.element("bridgeToken").value,"local-test");
  assert.equal(ui.element("bridgePort").value,"45814");
  assert.equal(JSON.stringify(ui.messages).includes("local-test"),false);
});

test("desktop manifest, registration, cold reconnect and poll use the same local origin", async () => {
  assert.deepEqual(manifest.networkAccess.allowedDomains, ["http://localhost:45814"]);
  const requests = [];
  const ui = openUi(async (url, options) => {
    requests.push({ url, options });
    if (requests.length === 1) throw new Error("offline");
    if (url.includes("/poll")) return new Promise(() => {});
    return { ok: true };
  });
  ui.restore();
  await flush();
  assert.equal(ui.timers.size, 1);
  assert.equal(ui.messages.some((m) => m.type === "save-pairing"), false);
  await [...ui.timers][0]();
  await flush();
  assert.equal(requests.length, 3);
  for (const { url } of requests) {
    assert.equal(new URL(url).origin, manifest.networkAccess.allowedDomains[0]);
    assert.equal(url.includes("local-test"), false);
  }
  assert.equal(requests[2].options.headers.Authorization, "Bearer local-test");
  assert.equal(ui.messages.filter((m) => m.type === "save-pairing").length, 1);
  ui.element("bridgeDisconnect").click();
  assert.equal(requests[2].options.signal.aborted, true);
  assert.ok(requests.at(-1).url.endsWith("/plugin/disconnect"));
});

test("rejected pairing and late responses after Disconnect do not persist or retry", async () => {
  for (const rejected of [true, false]) {
    let reply;
    const ui = openUi(() => new Promise((resolve) => { reply = resolve; }));
    ui.restore();
    if (!rejected) ui.element("bridgeDisconnect").click();
    reply({ ok: !rejected, status: rejected ? 401 : 200 });
    await flush();
    assert.equal(ui.timers.size, 0);
    assert.equal(ui.messages.some((m) => m.type === "save-pairing"), false);
    assert.equal(ui.element("bridgeConnect").disabled, false);
  }
});

function multiPreviewPanel(count=3) {
  const {window,messages,element:el}=openUi(()=>assert.fail("local preview only"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  const select=version=>post({type:"selection",ok:false,count,selectionVersion:version});
  const reply=(req,rows,extra)=>post({...req,type:"multiple-preview",rows,...extra});
  const click=()=>{el("previewExport").onclick();return messages.at(-1);};
  post({type:"preferences",value:{lang:"zh"}});
  el("scale").value="1.5";
  el("mode").value="markedThenAuto";
  el("containerStrategy").value="independent";
  el("backdrop").value="separate";
  select(3);
  const row={name:"<img>",nodeType:"FRAME",id:"6:2",nodes:8,layers:5,reference:true,rgbaBytes:524288};
  return {messages,el,post,select,reply,click,row};
}

test("frame reference only travels with the selected frame and modes with a reference",()=>{
  const {messages,el,post,click}=multiPreviewPanel();
  const select=(id,nodeType="FRAME")=>post({type:"selection",ok:true,id,name:"Example",nodeType});
  select("a");
  assert.equal(el("referenceOption").hidden,false);
  el("frameReference").checked=true;
  assert.equal(click().frameReference,true);
  el("mode").value="noReference";
  el("mode").onchange();
  assert.equal(el("referenceOption").hidden,true);
  assert.equal(messages.at(-1).frameReference,undefined);
  el("mode").value="referenceOnly";
  el("mode").onchange();
  assert.equal(messages.at(-1).frameReference,true);
  select("b");
  assert.equal(el("frameReference").checked,false);
  select("c","GROUP");
  assert.equal(el("referenceOption").hidden,true);
});

test("multi panel checks only on request and totals successful rows across batches without enabling export",()=>{
  const {messages,el,post,select,reply,click,row}=multiPreviewPanel();
  assert.ok(el("export").disabled && el("inspect").disabled && el("allowEdit").disabled);
  assert.equal(el("previewExport").textContent,"多选预检");
  assert.ok(!el("previewExport").disabled);
  el("scale").reportValidity=()=>false;
  click();
  assert.ok(!messages.some(m=>m.type==="preview-multiple"));
  el("scale").reportValidity=()=>true;
  const first=click();
  assert.deepEqual({...first},{type:"preview-multiple",offset:0,requestId:first.requestId,selectionVersion:3,
    scale:1.5,mode:"markedThenAuto",containerStrategy:"independent",backdrop:"separate"});
  assert.ok(!el("multiReport").hidden && el("actions").hidden && el("home").hidden);
  const skip={skip:"node-limit",name:"Another",nodeType:"INSTANCE",id:"6:4"};
  for (const change of [{offset:1},{requestId:0},{selectionVersion:99}]) reply(first,[row],change);
  assert.equal(messages.at(-1),first);
  assert.equal(el("multiList").textContent,"");
  reply(first,[row,skip]);
  const more=messages.at(-1);
  assert.deepEqual({...more},{...first,offset:2});
  reply(first,[row]);
  assert.equal(messages.at(-1),more);
  reply(more,[{...row,id:"6:3"}]);
  assert.equal(el("multiList").children.length,3);
  assert.match(el("multiList").textContent,/<img>6:2.*512 KiB.*10,000.*跳过.*<img>6:3/);
  assert.equal(el("multiOk").textContent,"2");
  assert.equal(el("multiSkip").textContent,"1");
  assert.equal(el("multiSize").textContent,"1.0 MiB");
  assert.match(el("multiSummary").textContent,/16 个可见节点.*10 张切图.*2 张参考图/);
  assert.match(el("multiStatus").textContent,/预检完成.*3 \/ 3/);
  post({type:"preferences",value:{lang:"en"}});
  select(3);
  assert.ok(!el("multiReport").hidden);
  assert.match(el("multiList").textContent,/Over 10,000 visible nodes/);
  assert.equal(el("multiAction").textContent,"Recheck");
  assert.equal(messages.filter(m=>m.type==="preview-multiple").length,2);
  el("multiReport").onkeydown({key:"Escape"});
  assert.ok(!el("home").hidden && !el("actions").hidden && el("multiReport").hidden);
  assert.equal(el("multiList").textContent,"");
  assert.equal(el("previewExport").textContent,"Check selection");
  assert.ok(!messages.some(m=>["export-package","preview-export","allow-edit","allow-export","agent-command"].includes(m.type)));
});

test("multi panel bounds list rendering, stops on demand and ignores old results on retry or selection changes",()=>{
  const {messages,el,select,post,reply,click,row}=multiPreviewPanel(43);
  const first=click(),list=el("multiList");
  const rows=Array.from({length:20},(_,i)=>({...row,name:"First "+i}));
  reply(first,rows);
  const before=list.children[0];
  const more=messages.at(-1);
  reply(more,rows.map(r=>({...r,name:"Second"})));
  const last=messages.at(-1);
  assert.equal(list.children[0],before);
  assert.equal(list.children.length,20);
  el("multiNext").onclick();
  assert.match(list.textContent,/21Second/);
  assert.equal(el("multiPage").textContent,"2 / 2");
  el("multiAction").onclick();
  reply(last,[row,row,row]);
  assert.match(el("multiStatus").textContent,/已停止.*40 \/ 43/);
  assert.equal(el("multiProgress").value,40);
  el("multiPrev").onclick();
  assert.match(list.textContent,/1First 0/);
  el("multiAction").onclick();
  const retry=messages.at(-1);
  assert.notEqual(retry.requestId,first.requestId);
  assert.equal(retry.offset,0);
  reply(first,rows);
  assert.equal(list.textContent,"");
  reply(retry,[row]);
  const pending=messages.at(-1);
  select(4);
  reply(pending,[row]);
  assert.equal(list.textContent,"");
  assert.ok(el("multiReport").hidden && !el("home").hidden);
  el("mode").value="referenceOnly";
  el("scale").value="2";
  const latest=click();
  assert.deepEqual([latest.selectionVersion,latest.mode,latest.scale,latest.containerStrategy],[4,"referenceOnly",2,"auto"]);
  post({type:"selection",ok:true,id:"single",name:"One",nodeType:"FRAME"});
  reply(latest,rows);
  assert.ok(el("multiReport").hidden && !el("export").disabled);
  assert.equal(click().type,"preview-export");
});

test("multi panel treats all skips, interrupted replies and edit review as distinct from a zero-byte success",()=>{
  const {messages,el,post,reply,click,row}=multiPreviewPanel(2);
  reply(click(),[{skip:"unsupported",nodeType:"TEXT"},{skip:"nested",name:"Child"}]);
  assert.equal(el("multiSize").textContent,"—");
  assert.equal(el("multiSkip").textContent,"2");
  assert.match(el("multiList").textContent,/TEXT.*仅检查画框.*位于另一个已选画面内/);
  el("multiAction").onclick();
  reply(messages.at(-1),[],{error:"busy"});
  assert.match(el("multiStatus").textContent,/插件正忙/);
  el("multiAction").onclick();
  reply(messages.at(-1),[]);
  assert.match(el("multiStatus").textContent,/预检中断/);
  el("multiAction").onclick();
  reply(messages.at(-1),[row]);
  reply(messages.at(-1),[],{error:"selection"});
  assert.equal(messages.at(-1).type,"refresh-selection");
  assert.ok(el("multiReport").hidden && !el("multiList").textContent);
  const abandoned=click();
  post({type:"batch-review",plan:{planId:"review",expiresAt:Date.now()+10000,changes:[]}});
  reply(abandoned,[row]);
  assert.ok(el("multiReport").hidden && !el("review").hidden && el("previewExport").disabled);
  post({type:"batch-review",plan:null});
  assert.ok(!el("previewExport").disabled);
  const pending=click();
  el("mini").onclick();
  reply(pending,[row]);
  assert.ok(el("multiReport").hidden && !el("multiList").textContent);
});

test("preflight is opt-in and drops stale responses across settings, selection and export",()=>{
  const {window,messages,element:el,timers}=openUi(()=>assert.fail("local preview only"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  const select=id=>post({type:"selection",ok:true,nodeType:"FRAME",id,name:"Test"});
  post({type:"preferences",value:{lang:"zh"}});
  select("a");
  el("scale").value="2";
  el("mode").value="markedThenAuto";
  el("containerStrategy").value="independent";
  el("mode").onchange();
  assert.ok(!messages.some(m=>m.type==="preview-export"));
  el("previewExport").onclick();
  const first=messages.at(-1);
  assert.equal(first.containerStrategy,"independent");
  assert.equal(first.nodeId,"a");
  assert.equal(first.scale,2);
  const estimate={nodes:30,scale:2,reference:true,layers:12,assets:13,rgbaBytes:8388608,
    largest:{width:2048,height:512},reduced:{scale:1,rgbaBytes:2097152}};
  const reply=(request,data)=>post({type:"export-preview",requestId:request.requestId,nodeId:request.nodeId,...data});
  reply(first,{estimate});
  assert.match(el("previewSummary").textContent,/30.*12.*1/);
  assert.match(el("previewLargest").textContent,/2048.*512/);
  assert.match(el("previewVolume").textContent,/8.0 MiB/);
  assert.match(el("reduceScale").textContent,/1×.*2.0 MiB/);
  el("reduceScale").onclick();
  assert.equal(el("scale").value,"1");
  assert.equal(messages.at(-1).scale,1);
  reply(first,{error:"stale"});
  assert.doesNotMatch(el("previewSummary").textContent,/stale/);
  el("mode").value="referenceOnly";
  el("mode").onchange();
  assert.equal(messages.at(-1).containerStrategy,"auto");
  el("scale").oninput();
  assert.equal(timers.size,1);
  select("b");
  assert.equal(timers.size,0);
  reply(messages.at(-1),{estimate});
  assert.equal(el("exportPreview").hidden,true);
  el("previewExport").onclick();
  reply(messages.at(-1),{error:"limit"});
  assert.equal(el("previewSummary").textContent,"limit");
  assert.equal(el("previewDetail").hidden,true);
  el("closePreview").onclick();
  assert.equal(el("exportPreview").hidden,true);
  el("previewExport").onclick();
  const latest=messages.at(-1);
  assert.ok(!messages.some(m=>["export-package","allow-edit","allow-export","agent-command"].includes(m.type)));
  el("export").click();
  const actual=messages.at(-1);
  assert.equal(actual.type,"export-package");
  for(const key of ["scale","containerStrategy","nodeId","mode","backdrop"]) assert.equal(actual[key],latest[key]);
  reply(latest,{estimate});
  assert.equal(el("exportPreview").hidden,true);
  assert.equal(el("previewExport").hidden,true);
});

function imageReportPanel(lang,error) {
  const {window,context,messages,element:el}=openUi(()=>assert.fail("local only"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang}});
  post({type:"selection",ok:true,id:"root",nodeType:"FRAME",name:"Frame"});
  el("previewExport").onclick();
  const request=messages.at(-1);
  const estimate={nodes:43,layers:1,scale:1,reference:true,rgbaBytes:80,largest:{width:5,height:4}};
  post({type:"export-preview",nodeId:"root",requestId:request.requestId,...(error ? {error} : {estimate})});
  assert.ok(!el("showImages").hidden && !messages.some(m=>m.type==="inspect-images"));
  el("showImages").onclick();
  const reply=(msg,body)=>post({type:"image-report",nodeId:"root",requestId:msg.requestId,...body});
  return {window,context,el,messages,post,reply};
}

test("image report groups problems per layer, shares the pager and rejects old page or selection replies",()=>{
  const {el,messages,post,reply}=imageReportPanel("zh");
  const first=messages.at(-1);
  assert.deepEqual({...first},{type:"inspect-images",nodeId:"root",requestId:first.requestId,page:0});
  assert.ok(el("sliceFoot").hidden && el("fontModes").hidden && !el("fontFoot").hidden);
  assert.match(el("sliceSummary").textContent,/正在检查/);
  const row={name:"<img>",parents:["Card"],fills:{unassigned:2,unreadable:1},strokes:{unresolved:1}};
  const images={nodes:43,fills:20,strokes:8,unique:4,unassigned:16,unresolved:7,unreadable:1,
    affected:21,start:0,page:0,pages:2,rows:[row,{...row,strokes:null}]};
  reply(first,{nodeId:"wrong",images});
  assert.equal(el("sliceList").textContent,"");
  reply(first,{images});
  assert.match(el("sliceSummary").textContent,/可见图层 43.*填充 20.*描边 8.*不同引用 4.*21 层/);
  assert.match(el("imageCounts").textContent,/未指定图片16引用无法解析7无法读取1/);
  assert.match(el("sliceList").textContent,/<img>.*同名 1\/2.*Card.*填充未指定图片 × 2.*无法读取 × 1.*描边引用无法解析 × 1/);
  assert.ok(el("fontPrev").disabled && !el("fontNext").disabled);
  reply(first,{error:"busy"});
  assert.ok(el("sliceList").textContent);
  el("fontNext").onclick();
  const next=messages.at(-1);
  assert.equal(next.page,1);
  el("fontNext").onclick();
  assert.equal(messages.at(-1),next);
  reply(first,{images});
  assert.ok(el("imageCounts").hidden && !el("sliceList").textContent);
  reply(next,{images:{...images,page:1,start:20,rows:[{...row,pathUnavailable:true}]}});
  assert.match(el("sliceList").textContent,/21<img>路径不可用/);
  assert.ok(el("fontNext").disabled);
  el("sliceRefresh").onclick();
  const loading=messages.at(-1);
  assert.equal(loading.page,1);
  reply(loading,{images:{...images,page:0,pages:1}});
  assert.ok(el("fontPager").hidden);
  el("sliceRefresh").onclick();
  const stale=messages.at(-1);
  assert.equal(stale.page,0);
  post({type:"selection",ok:true,id:"other",nodeType:"FRAME",name:"New"});
  reply(stale,{images});
  assert.ok(el("sliceReport").hidden && el("exportPreview").hidden && !el("sliceList").textContent);
  assert.equal(el("imageCounts").textContent,"");
});

test("image report separates empty, healthy and failed checks, even when the export estimate failed",()=>{
  const {el,messages,post,reply}=imageReportPanel("en","estimate failed");
  assert.ok(el("previewDetail").hidden);
  const images={nodes:1,fills:0,strokes:0,unique:0,unassigned:0,unresolved:0,unreadable:0,
    affected:0,start:0,page:0,pages:1,rows:[]};
  for(const [extra,expected] of [[{nodes:0},/No visible layers/],[{},/No visible image fills/],
      [{fills:2,unique:1},/references resolved/]]) {
    reply(messages.at(-1),{images:{...images,...extra}});
    assert.match(el("sliceList").textContent,expected);
    el("sliceRefresh").onclick();
  }
  for(const [error,expected] of [["limit",/10,000/],["busy",/busy/],["selection",/Selection changed/],
      ["private-error",/Could not check/]]) {
    reply(messages.at(-1),{error});
    assert.match(el("sliceSummary").textContent,expected);
    assert.ok(el("imageCounts").hidden && !el("sliceList").textContent && !el("sliceRefresh").disabled);
    el("sliceRefresh").onclick();
  }
  const before=messages.at(-1);
  post({type:"preferences",value:{lang:"zh"}});
  const translated=messages.at(-1);
  assert.equal(translated.type,"inspect-images");
  const preview=messages.filter(m=>m.type==="preview-export").at(-1);
  assert.equal(preview.includeSlices,false);
  post({type:"export-preview",requestId:preview.requestId,nodeId:"root",error:"新估算失败"});
  reply(before,{images});
  assert.match(el("sliceSummary").textContent,/正在检查/);
  reply(translated,{images});
  assert.match(el("sliceList").textContent,/没有可见的图片/);
  el("sliceReport").onkeydown({key:"Escape"});
  assert.ok(!el("actions").hidden && el("sliceReport").hidden && el("imageCounts").hidden);
  assert.equal(el("previewSummary").textContent,"新估算失败");
  assert.deepEqual({...messages.at(-1)},{type:"close-images",requestId:translated.requestId,nodeId:"root"});
  el("showFonts").onclick();
  assert.ok(!el("sliceFoot").hidden && !el("fontModes").hidden && el("imageCounts").hidden);
  assert.equal(messages.at(-1).fontPage,0);
});

function imageFilterPanel(lang) {
  const panel=imageReportPanel(lang);
  const {messages,reply,el}=panel;
  const row={name:"Icon",parents:["Bar"],fills:{unresolved:2,unassigned:1},strokes:{unresolved:1}};
  const images={nodes:60,fills:87,strokes:5,unique:3,unassigned:23,unresolved:44,unreadable:0,
    affected:42,matched:42,start:0,page:0,pages:3,rows:[row]};
  const show=overrides=>reply(messages.at(-1),{images:{...images,...overrides}});
  show();
  return {...panel,show,images,counts:el("imageCounts"),list:el("sliceList")};
}

test("image filters keep full counts, highlight matching issues and return to the previous unfiltered page",()=>{
  const {show,el,messages,reply,images,counts,list}=imageFilterPanel("zh");
  assert.ok(el("imageScope").hidden);
  el("fontNext").onclick();
  show({page:1,start:20});
  const [unset,lost,failed]=counts.children;
  assert.equal(lost["aria-pressed"],"false");
  assert.match(lost["aria-label"],/引用无法解析.*44 项/);
  assert.ok(failed.disabled);
  const before=messages.length;
  failed.onclick();
  assert.equal(messages.length,before);
  const oldLocate=list.children[0].children.at(-1).children[0];
  lost.onclick();
  const first=messages.at(-1);
  assert.deepEqual({...first},{type:"inspect-images",requestId:first.requestId,nodeId:"root",page:0,filter:"unresolved"});
  assert.ok(el("clearImageFilter").disabled && counts.hidden);
  el("clearImageFilter").onclick();
  oldLocate.onclick();
  assert.equal(messages.at(-1),first);
  show({filter:"unresolved",matched:21,pages:2});
  assert.match(counts.textContent,/未指定图片23引用无法解析44无法读取0/);
  assert.match(el("sliceSummary").textContent,/需检查 42 层/);
  assert.equal(counts.children[1]["aria-pressed"],"true");
  assert.equal(el("imageMatchCount").textContent,"引用无法解析 · 匹配 21 层");
  const info=list.children[0].children[1];
  assert.match(info.textContent,/未指定图片 × 1.*引用无法解析 × 2.*描边引用无法解析 × 1/);
  assert.equal(info.children[2].children[1].children.at(-1).className,"image-match");
  unset.onclick();
  assert.equal(messages.at(-1),first);
  el("fontNext").onclick();
  const next=messages.at(-1);
  assert.deepEqual([next.page,next.filter],[1,"unresolved"]);
  reply(first,{images});
  assert.equal(list.textContent,"");
  show({filter:"unresolved",matched:21,page:1,start:20,pages:2});
  const locate=list.children[0].children.at(-1).children[0];
  assert.match(locate["aria-label"],/定位 21/);
  locate.onclick();
  const focus=messages.at(-1);
  assert.equal(focus.requestId,next.requestId);
  assert.equal(focus.index,0);
  assert.equal(focus.filter,undefined);
  counts.children[0].onclick();
  const switched=messages.at(-1);
  assert.deepEqual([switched.page,switched.filter],[0,"unassigned"]);
  show({filter:"unassigned",matched:22,pages:2});
  locate.onclick();
  assert.equal(messages.at(-1),switched);
  el("clearImageFilter").onclick();
  assert.equal(messages.at(-1).page,1);
  assert.ok(!("filter" in messages.at(-1)));
  show({page:1,start:20});
  assert.ok(el("imageScope").hidden && !el("imageMatchCount").textContent);
  assert.ok(counts.children.every(button=>button["aria-pressed"]==="false"));
});

test("image filters retain an empty selection after refresh and can be cleared by toggling the active count",()=>{
  const {el,post,reply,messages,images,counts,list}=imageFilterPanel("en");
  counts.children[1].onclick();
  reply(messages.at(-1),{images:{...images,filter:"unresolved",matched:1,pages:1}});
  assert.equal(el("imageMatchCount").textContent,"Unresolved · 1 layer");
  el("sliceRefresh").onclick();
  const refresh=messages.at(-1);
  assert.equal(refresh.filter,"unresolved");
  const empty={...images,filter:"unresolved",matched:0,affected:20,unresolved:0,pages:1,rows:[]};
  reply(refresh,{images:empty,canRestore:true});
  assert.match(list.textContent,/No layers match/);
  assert.equal(el("imageMatchCount").textContent,"Unresolved · 0 layers");
  assert.ok(!el("sliceFoot").hidden && !el("restoreView").disabled && el("fontPager").hidden);
  assert.ok(!counts.children[1].disabled && counts.children[1]["aria-pressed"]==="true");
  post({type:"preferences",value:{lang:"zh"}});
  const translated=messages.at(-1);
  assert.equal(translated.filter,"unresolved");
  assert.ok(!("filter" in messages.filter(m=>m.type==="preview-export").at(-1)));
  reply(translated,{images:empty});
  assert.match(list.textContent,/当前没有匹配/);
  assert.ok(el("sliceFoot").hidden);
  assert.equal(el("clearImageFilter").textContent,"清除筛选");
  counts.children[1].onclick();
  assert.ok(!("filter" in messages.at(-1)));
  reply(messages.at(-1),{images});
  const button=counts.children[0];
  button.onclick();
  const abandoned=messages.at(-1);
  post({type:"selection",ok:true,id:"other",nodeType:"FRAME",name:"New"});
  reply(abandoned,{images:{...images,filter:"unassigned"}});
  button.onclick();
  assert.equal(messages.at(-1).type,"close-images");
  assert.ok(el("imageScope").hidden && !counts.textContent && !list.textContent);
});

test("image filters allow recovery from a failed or mismatched report without exposing unrelated rows",()=>{
  const {el,messages,images,counts,reply,list}=imageFilterPanel("en");
  counts.children[0].onclick();
  reply(messages.at(-1),{error:"busy",canRestore:true});
  assert.match(el("sliceSummary").textContent,/busy/);
  assert.ok(!el("imageScope").hidden && !el("clearImageFilter").disabled && !el("restoreView").disabled);
  el("sliceRefresh").onclick();
  assert.equal(messages.at(-1).filter,"unassigned");
  reply(messages.at(-1),{images});
  assert.equal(list.textContent,"");
  assert.match(el("sliceSummary").textContent,/Clear the image filter/);
  el("clearImageFilter").onclick();
  assert.equal(messages.at(-1).filter,undefined);
  reply(messages.at(-1),{images});
  assert.ok(el("imageScope").hidden && list.textContent.includes("Icon"));
});

test("image positions show all issues on demand and page within a filtered layer independently",()=>{
  const {el,post,show,messages,counts,list}=imageFilterPanel("zh");
  const old=list.children[0].children[1].children.at(-1);
  counts.children[1].onclick();
  show({filter:"unresolved",matched:22,pages:2});
  el("fontNext").onclick();
  const page=messages.at(-1);
  show({filter:"unresolved",matched:22,pages:2,page:1,start:20});
  const item=list.children[0],button=item.children[1].children.at(-1),panel=item.children[2];
  assert.ok(panel.hidden && button["aria-expanded"]==="false");
  assert.equal(button["aria-controls"],panel.id);
  assert.match(button["aria-label"],/查看图片问题位置 21 · Icon/);
  assert.ok(!messages.some(m=>m.type==="inspect-image-positions"));
  old.onclick();
  assert.equal(messages.at(-1),page);
  button.onclick();
  const req=messages.at(-1);
  assert.deepEqual({...req},{type:"inspect-image-positions",requestId:page.requestId,nodeId:"root",
    index:0,detailId:1,page:0});
  assert.ok(!panel.hidden && button["aria-expanded"]==="true");
  const positions={count:6,page:0,pages:2,start:0,rows:[
    {field:"fills",segment:3,paint:4,reason:"unresolved"},
    {field:"fills",segment:null,paint:2,reason:"unassigned"},
    {field:"strokes",paint:null,segment:null,reason:"unreadable"}
  ]};
  const receive=(request,changes)=>post({...request,type:"image-positions",positions,...changes});
  for (const extra of [{nodeId:"other"},{index:1},{requestId:0},{detailId:0},{type:"mixed-fonts"}]) receive(req,extra);
  assert.match(panel.textContent,/正在核对位置/);
  receive(req);
  assert.match(panel.textContent,/本层 6 处问题.*1 \/ 2.*样式段 3 · 填充 4引用无法解析.*填充 2未指定图片.*描边 · 位置未知无法读取.*从上往下数/);
  assert.match(panel.children[1].children[1].className,/image-match/);
  assert.doesNotMatch(panel.children[2].children[1].className,/image-match/);
  const [,prev,,next]=panel.children[0].children;
  assert.ok(prev.disabled && !next.disabled);
  prev.onclick();
  assert.equal(messages.at(-1),req);
  next.onclick();
  const more=messages.at(-1);
  assert.deepEqual({...more},{...req,page:1,detailId:2});
  next.onclick();
  receive(req,{error:"stale"});
  assert.equal(messages.at(-1),more);
  assert.match(panel.textContent,/正在核对/);
  receive(more,{positions:{...positions,page:1,rows:[{field:"strokes",segment:null,paint:9,reason:"unresolved"}]}});
  receive(more,{error:"stale"});
  assert.match(panel.textContent,/2 \/ 2.*描边 9引用无法解析/);
  assert.ok(panel.children[0].children.at(-1).disabled);
  assert.equal(el("fontPage").textContent,"2 / 2");
  assert.equal(counts.children[1]["aria-pressed"],"true");
  button.onclick();
  assert.ok(panel.hidden && !panel.textContent);
  next.onclick();
  assert.equal(messages.at(-1),more);
  assert.ok(!messages.some(m=>/^(focus-|copy-|allow-)/.test(m.type)));
});

test("image positions discard late replies after collapse, refresh, selection changes and stale actions",()=>{
  const {el,show,post,messages,images,list}=imageFilterPanel("en");
  const row=images.rows[0],rows=[row,{...row},{...row,pathUnavailable:true}];
  el("sliceRefresh").onclick();
  show({rows});
  const toggle=i=>list.children[i].children[1].children.at(-1);
  const first=toggle(0),second=toggle(1),a=list.children[0].children[2],b=list.children[1].children[2];
  const send=(req,error)=>post({...req,type:"image-positions",error,positions:{count:1,page:0,pages:1,
    rows:[{field:"fills",segment:2,paint:null,reason:"unreadable"}]}});
  assert.ok(!toggle(2).onclick);
  first.onclick();
  const old=messages.at(-1);
  second.onclick();
  const current=messages.at(-1);
  send(old);
  assert.ok(a.hidden && !a.textContent && !b.hidden);
  send(current);
  assert.match(b.textContent,/1 issue on this layer.*Run 2 · Fill · Position unknownUnreadable/);
  second.onclick();
  second.onclick();
  const closed=messages.at(-1);
  second.onclick();
  send(closed);
  assert.ok(b.hidden && !b.textContent);
  for (const [code,pattern] of [["busy",/Plugin busy/],["unavailable",/Could not read/],["stale",/reference changed/]]) {
    first.onclick();
    send(messages.at(-1),code);
    assert.match(a.textContent,pattern);
    first.onclick();
  }
  first.onclick();
  const checking=messages.at(-1);
  list.children[0].children.at(-1).children[0].onclick();
  post({...messages.at(-1),type:"image-view",error:"stale"});
  send(checking);
  assert.ok(a.hidden && !a.textContent);
  second.onclick();
  const abandoned=messages.at(-1);
  el("sliceRefresh").onclick();
  show({rows});
  const refreshed=messages.at(-1);
  second.onclick();
  send(abandoned);
  assert.equal(messages.at(-1),refreshed);
  assert.doesNotMatch(list.textContent,/Position unknown/);
  toggle(0).onclick();
  const pending=messages.at(-1);
  post({type:"selection",ok:true,id:"other",nodeType:"FRAME",name:"Other"});
  send(pending);
  assert.ok(!list.textContent && el("sliceReport").hidden);
});

test("image copy binds the filtered row to the image request and clears manual fallback on navigation",async()=>{
  const {el,window,show,post,messages,counts,list}=imageFilterPanel("zh");
  const actions=()=>list.children[0].children.at(-1).children;
  const complete=(req,extra)=>post({...req,type:"image-locator",locator:"F2U-N-0000-0000-1A2-ABC",...extra});
  const old=actions()[1];
  old.onclick();
  const pending=messages.at(-1);
  counts.children[1].onclick();
  show({filter:"unresolved",matched:21,pages:2});
  el("fontNext").onclick();
  const second=messages.at(-1);
  show({filter:"unresolved",matched:21,page:1,start:20,pages:2});
  old.onclick();
  complete(pending);
  assert.equal(messages.at(-1),second);
  const [locate,button]=actions();
  assert.match(button["aria-label"],/复制 ID 21 · Icon · Bar/);
  locate.onclick();
  const focus=messages.at(-1);
  button.onclick();
  assert.equal(messages.at(-1),focus);
  post({...focus,type:"image-view",canRestore:true});
  button.onclick();
  const request=messages.at(-1);
  assert.deepEqual({...request},{type:"copy-image-id",nodeId:"root",requestId:second.requestId,index:0,copyId:request.copyId});
  for (const change of [{copyId:0},{nodeId:"wrong"},{index:1},{requestId:pending.requestId},
    {type:"font-locator"},{type:"slice-locator"}]) complete(request,change);
  assert.ok(!window.copyAttempts);
  complete(request);
  complete(request);
  await flush();
  assert.equal(window.copyAttempts,1);
  assert.equal(el("sliceFallback").value,"F2U-N-0000-0000-1A2-ABC");
  assert.match(el("sliceStatus").textContent,/第 21 项.*手动/);
  assert.equal(list.children[0]["aria-current"],"true");
  assert.ok(!el("restoreView").disabled);
  el("clearImageFilter").onclick();
  assert.ok(el("sliceFallback").hidden && !el("sliceFallback").value);
  show();
  window.copyAllowed=true;
  actions()[1].onclick();
  complete(messages.at(-1));
  await flush();
  assert.equal(window.copyAttempts,2);
  assert.match(el("sliceStatus").textContent,/已复制第 1 项/);
  assert.ok(el("sliceFallback").hidden && !el("sliceFallback").value);
});

test("image copy handles stale or unavailable IDs and discards late clipboard replies",async()=>{
  const {el,context,window,post,messages,list,show}=imageFilterPanel("en");
  const copy=()=>{
    list.children[0].children.at(-1).children[1].onclick();
    return {...messages.at(-1),type:"image-locator",locator:"F2U-N-0000-0000-1A2-ABC"};
  };
  post({...copy(),error:"stale"});
  assert.match(el("sliceStatus").textContent,/image reference changed/);
  post({...copy(),error:"identity"});
  assert.match(el("sliceStatus").textContent,/enable IDs/);
  post({...copy(),locator:"1:2"});
  assert.ok(!window.copyAttempts);
  let reject;
  context.navigator={clipboard:{writeText:()=>new Promise((resolve,fail)=>{reject=fail;})}};
  post(copy());
  el("sliceRefresh").onclick();
  show();
  reject(Error("blocked"));
  await flush();
  assert.ok(el("sliceFallback").hidden && !el("sliceFallback").value);
  assert.doesNotMatch(el("sliceStatus").textContent,/manually/);
  const pending=copy();
  post({type:"selection",ok:true,id:"other",nodeType:"FRAME",name:"New"});
  post(pending);
  assert.equal(window.copyAttempts,1);
  assert.ok(!messages.some(m=>["focus-image","id-enable","allow-edit","allow-export"].includes(m.type)));
});

test("image location sends only the current row, ignores obsolete buttons and restores after a failed refresh",()=>{
  const {el,messages,post,reply}=imageReportPanel("zh");
  const first=messages.at(-1);
  const row={name:"Icon",parents:["Bar"],fills:{unresolved:1}};
  const images={nodes:33,fills:30,strokes:0,unique:2,unassigned:0,unresolved:21,unreadable:0,
    affected:21,start:0,page:0,pages:2,rows:[row,{...row,pathUnavailable:true}]};
  reply(first,{images});
  const list=el("sliceList"), [item,bad]=list.children;
  const locate=item.children.at(-1).children[0], disabled=bad.children.at(-1).children[0];
  assert.ok(!el("sliceFoot").hidden && el("restoreView").disabled);
  assert.equal(item.children.at(-1).children.length,2);
  assert.match(locate["aria-label"],/定位 1.*Icon.*Bar/);
  assert.equal(disabled.disabled,true);
  disabled.onclick();
  const disabledCopy=bad.children.at(-1).children[1];
  assert.ok(disabledCopy.disabled);
  disabledCopy.onclick();
  assert.equal(messages.at(-1),first);
  locate.onclick();
  const move=messages.at(-1);
  assert.deepEqual({...move},{type:"focus-image",nodeId:"root",requestId:first.requestId,index:0,turn:1});
  locate.onclick();
  assert.equal(messages.at(-1),move);
  for (const extra of [{turn:0},{type:"slice-view"},{nodeId:"other"},{requestId:0}])
    post({...move,type:"image-view",canRestore:true,...extra});
  assert.equal(el("restoreView").disabled,true);
  post({...move,type:"image-view",canRestore:true});
  assert.equal(item["aria-current"],"true");
  assert.equal(el("restoreView").disabled,false);
  el("fontNext").onclick();
  const next=messages.at(-1);
  reply(next,{images:{...images,start:20,page:1,rows:[row]},canRestore:true});
  locate.onclick();
  assert.equal(messages.at(-1),next);
  const another=list.children[0].children.at(-1).children[0];
  assert.match(another["aria-label"],/定位 21/);
  another.onclick();
  const stale=messages.at(-1);
  assert.equal(stale.requestId,next.requestId);
  post({...stale,type:"image-view",error:"stale",canRestore:true});
  assert.match(el("sliceStatus").textContent,/图片引用已变化/);
  assert.equal(el("restoreView").disabled,false);
  el("sliceRefresh").onclick();
  const refresh=messages.at(-1);
  reply(refresh,{error:"busy",canRestore:true});
  another.onclick();
  assert.equal(messages.at(-1),refresh);
  assert.ok(!el("sliceFoot").hidden && !el("restoreView").disabled);
  el("restoreView").onclick();
  const restore=messages.at(-1);
  assert.equal(restore.type,"restore-images");
  assert.equal(restore.requestId,refresh.requestId);
  post({...restore,type:"image-view",canRestore:false});
  assert.equal(el("restoreView").disabled,true);
  el("sliceBack").onclick();
  assert.equal(messages.at(-1).type,"close-images");
  assert.equal(messages.at(-1).requestId,refresh.requestId);
});

test("image view preserves restore when no issues remain and closes safely during a page request",()=>{
  const {el,messages,post,reply}=imageReportPanel("en");
  const images={nodes:4,fills:2,strokes:0,unique:1,unassigned:0,unresolved:1,unreadable:0,
    affected:1,start:0,page:0,pages:1,rows:[{name:"Root",isRoot:true,fills:{unresolved:1}}]};
  reply(messages.at(-1),{images});
  const locate=el("sliceList").children[0].children.at(-1).children[0];
  locate.onclick();
  const old=messages.at(-1);
  post({...old,type:"image-view",canRestore:true});
  el("restoreView").onclick();
  const restore=messages.at(-1);
  post({...old,type:"image-view",error:"stale",canRestore:true});
  assert.doesNotMatch(el("sliceStatus").textContent,/changed/);
  post({...restore,type:"image-view",canRestore:false});
  locate.onclick();
  post({...messages.at(-1),type:"image-view",canRestore:true});
  el("sliceRefresh").onclick();
  reply(messages.at(-1),{images:{...images,rows:[],affected:0,unresolved:0},canRestore:true});
  assert.ok(!el("sliceFoot").hidden && !el("restoreView").disabled);
  assert.match(el("sliceList").textContent,/resolved/);
  el("sliceRefresh").onclick();
  const pending=messages.at(-1);
  el("sliceBack").onclick();
  assert.deepEqual({...messages.at(-1)},{type:"close-images",nodeId:"root",requestId:pending.requestId});
  reply(pending,{images,canRestore:true});
  assert.ok(!el("sliceList").textContent && el("sliceReport").hidden);
});

test("font preflight keeps healthy mixed layers neutral and clears warnings on failure or export",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("local only"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"zh"}});
  post({type:"selection",ok:true,nodeType:"TEXT",id:"text",name:"Label"});
  const preview=fonts=>{
    el("previewExport").onclick();
    const request=messages.at(-1);
    assert.equal(request.fontPage,undefined);
    post({type:"export-preview",requestId:request.requestId,nodeId:"text",fonts,
      estimate:{nodes:1,scale:1,layers:0,reference:true,rgbaBytes:80,largest:{width:5,height:4}}});
  };
  preview({total:1,missing:0,unknown:0,mixed:1});
  assert.match(el("fontSummary").textContent,/未发现缺失字体.*混合字体 1 层/);
  assert.equal(el("fontSummary")["data-warning"],"false");
  assert.equal(el("showFonts").hidden,true);
  preview({total:1,missing:0,unknown:1,mixed:0});
  assert.match(el("fontSummary").textContent,/无法读取 1 层/);
  assert.doesNotMatch(el("fontSummary").textContent,/未发现|缺失字体/);
  assert.equal(el("showFonts").hidden,false);
  assert.equal(el("showSlices").hidden,true);
  el("previewExport").onclick();
  post({type:"export-preview",requestId:messages.at(-1).requestId,nodeId:"text",error:"changed"});
  assert.equal(el("previewFonts").hidden,true);
  assert.equal(el("fontSummary").textContent,"");
  preview(undefined);
  assert.equal(el("previewFonts").hidden,true);
  preview({total:1,missing:1,unknown:0,mixed:0});
  assert.equal(el("fontSummary")["data-warning"],"true");
  el("export").click();
  assert.equal(messages.at(-1).type,"export-package");
  assert.equal(messages.at(-1).fontPage,undefined);
  assert.equal(el("previewFonts").hidden,true);
});

test("font preflight pages local layer details, refreshes safely and discards stale selection replies",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"en"}});
  post({type:"selection",ok:true,nodeType:"FRAME",id:"root",name:"Frame"});
  const estimate={nodes:33,scale:1,reference:true,referenceRgbaBytes:80,rgbaBytes:140,layers:2,largest:{width:5,height:4}};
  const reply=(request,fonts)=>post({type:"export-preview",requestId:request.requestId,nodeId:"root",estimate,fonts});
  const counts={total:31,missing:20,unknown:1,mixed:2};
  const rows=[{name:"<img>",parents:["<Card>"],mixed:true,missing:true},
    {name:"<img>",parents:[],family:"<Font>",style:"Bold",missing:true}];
  const first={...counts,start:0,page:0,pages:2,rows};
  el("previewExport").onclick();
  reply(messages.at(-1),counts);
  assert.match(el("fontSummary").textContent,/31 text layers.*20 with missing fonts.*1 unreadable.*2 mixed/);
  el("showFonts").onclick();
  const list=messages.at(-1);
  assert.equal(list.fontPage,0);
  assert.equal(list.includeSlices,false);
  reply(list,first);
  assert.equal(el("restoreView").disabled,true);
  assert.equal(el("fontFoot").hidden,false);
  assert.match(el("sliceList").textContent,/<img>.*Match 1\/2.*<Card>.*Missing font.*Mixed fonts.*<Font> · Bold/);
  assert.equal(el("fontPrev").disabled,true);
  el("fontNext").onclick();
  const next=messages.at(-1);
  assert.equal(next.fontPage,1);
  reply(list,first);
  assert.equal(el("sliceList").textContent,"");
  reply(next,{...counts,start:20,page:1,pages:2,rows:[{name:"Label",pathUnavailable:true}]});
  assert.equal(el("fontNext").disabled,true);
  assert.match(el("sliceList").textContent,/21LabelPath unavailableUnreadable/);
  assert.equal(el("fontPage").textContent,"2 / 2");
  el("fontPrev").onclick();
  assert.equal(messages.at(-1).fontPage,0);
  reply(messages.at(-1),first);
  el("sliceRefresh").onclick();
  reply(messages.at(-1),{total:1,missing:0,unknown:0,mixed:0,page:0,pages:1,rows:[]});
  assert.match(el("sliceSummary").textContent,/No missing fonts/);
  assert.equal(el("fontPager").hidden,true);
  el("sliceReport").onkeydown({key:"Escape"});
  assert.equal(el("showFonts").hidden,true);
  assert.equal(el("home").hidden,false);
  el("showSlices").onclick();
  assert.ok(messages.at(-1).includeSlices);
  assert.equal(messages.at(-1).fontPage,undefined);
  reply(messages.at(-1),counts);
  assert.equal(el("fontFoot").hidden,true);
  assert.equal(el("sliceFoot").hidden,false);
  el("sliceBack").onclick();
  el("showFonts").onclick();
  const stale=messages.at(-1);
  post({type:"selection",ok:true,nodeType:"FRAME",id:"root",name:"Frame",invalidateReport:true});
  reply(stale,first);
  assert.equal(el("sliceReport").hidden,true);
  assert.equal(el("sliceList").textContent,"");
  assert.equal(el("exportPreview").hidden,true);
  assert.ok(!messages.some(m=>["focus-slice","export-package","allow-edit","allow-export"].includes(m.type)));
});

function mixedFontPanel(lang) {
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang}});
  post({type:"selection",ok:true,nodeType:"FRAME",id:"root",name:"Frame"});
  const estimate={nodes:4,scale:1,reference:true,referenceRgbaBytes:80,rgbaBytes:80,layers:0,largest:{width:5,height:4}};
  const counts={total:3,missing:2,unknown:1,mixed:3};
  const reply=fonts=>post({type:"export-preview",requestId:messages.at(-1).requestId,nodeId:"root",estimate,fonts});
  el("previewExport").onclick();
  reply(counts);
  el("showFonts").onclick();
  const row={name:"Title",parents:[],mixed:true,missing:true};
  reply({...counts,page:0,pages:1,start:0,rows:[row,{...row,missing:false},{...row,pathUnavailable:true}]});
  const [one,two,bad]=el("sliceList").children;
  const toggle=item=>item.children[1].children.at(-1).children[1];
  const receive=(request,response)=>post({...request,type:"mixed-fonts",...response});
  return {el,messages,post,receive,first:toggle(one),second:toggle(two),bad:toggle(bad),
    panel:one.children[2],other:two.children[2]};
}

test("mixed font details separate list matches from layer warnings and limit navigation to the current disclosure",()=>{
  const {el,messages,receive,first,second,bad,panel,other}=mixedFontPanel("en");
  assert.ok(panel.hidden && other.hidden && !bad.onclick);
  assert.equal(first["aria-expanded"],"false");
  assert.match(first["aria-label"],/View fonts used 1.*Title/);
  assert.equal(messages.some(m=>m.type==="inspect-mixed-fonts"),false);
  const preview=messages.at(-1);
  first.onclick();
  const req=messages.at(-1);
  assert.deepEqual({...req},{type:"inspect-mixed-fonts",nodeId:"root",requestId:preview.requestId,index:0,page:0,detailId:1});
  assert.equal(first["aria-expanded"],"true");
  assert.match(panel.textContent,/Checking fonts/);
  const faces=[{family:"<img>",style:"Book",listed:true},{family:"A",style:"Bold",listed:false,labelTruncated:true}];
  const usage={faces,count:7,pages:2,page:0};
  receive(req,{usage});
  assert.match(panel.textContent,/7 fonts used.*1 \/ 2.*<img> · BookListed.*A · Bold.*shortened.*Not listed.*apply to the layer/);
  const [,prev,,next]=panel.children[0].children;
  assert.ok(prev.disabled && !next.disabled);
  next.onclick();
  const more=messages.at(-1);
  assert.equal(more.page,1);
  next.onclick();
  assert.equal(messages.at(-1),more);
  receive(req,{error:"stale"});
  assert.match(panel.textContent,/Checking/);
  receive(more,{usage:{...usage,page:1}});
  assert.match(panel.textContent,/2 \/ 2/);
  assert.equal(panel.children[0].children.at(-1).disabled,true);
  second.onclick();
  assert.ok(panel.hidden && !panel.textContent && !other.hidden);
  const unreadable=messages.at(-1);
  assert.equal(unreadable.index,1);
  receive(unreadable,{usage:{faces:[{...faces[0],listed:null}],count:1,pages:1,page:0}});
  assert.match(other.textContent,/1 font used.*Not checked.*list is unavailable/);
  assert.doesNotMatch(other.textContent,/Not listed|Missing/);
  next.onclick();
  assert.equal(messages.at(-1),unreadable);
  el("sliceList").children[1].children.at(-1).children[0].onclick();
  assert.equal(messages.at(-1).type,"focus-font");
  assert.equal(other.hidden,false);
});

test("mixed font panels reject late results after collapse, group changes or selection changes and localize errors",()=>{
  const {el,messages,post,receive,first,panel}=mixedFontPanel("zh");
  first.onclick();
  const old=messages.at(-1);
  first.onclick();
  assert.ok(panel.hidden && !panel.textContent);
  first.onclick();
  const now=messages.at(-1);
  for (const message of [old,{...now,index:1},{...now,nodeId:"other"},{...now,requestId:0}])
    receive(message,{error:"stale"});
  assert.match(panel.textContent,/正在核对/);
  receive(now,{error:"stale"});
  assert.match(panel.textContent,/图层已变化/);
  receive(now,{error:"busy"});
  assert.match(panel.textContent,/图层已变化/);
  for (const [error,expected] of [["busy",/插件正忙/],["unavailable",/无法读取/]]) {
    first.onclick();
    first.onclick();
    receive(messages.at(-1),{error});
    assert.match(panel.textContent,expected);
  }
  first.onclick();
  first.onclick();
  const pending=messages.at(-1);
  el("fontGroups").onclick();
  const grouping=messages.at(-1);
  first.onclick();
  receive(pending,{error:"stale"});
  assert.equal(messages.at(-1),grouping);
  assert.ok(grouping.fontGroups && !el("sliceList").textContent);
  post({type:"selection",ok:true,id:"other",nodeType:"TEXT",name:"Next"});
  receive(pending,{error:"unavailable"});
  assert.ok(el("sliceReport").hidden && !el("sliceList").textContent);
});

test("font groups and filtered layers keep independent pages, discard stale clicks and clear the chosen face",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"zh"}});
  post({type:"selection",ok:true,nodeType:"FRAME",id:"root",name:"Panel"});
  const estimate={nodes:63,scale:1,reference:true,referenceRgbaBytes:80,rgbaBytes:80,layers:0,largest:{width:5,height:4}};
  const counts={total:62,missing:61,unknown:1,mixed:2};
  const rows=[{name:"Label",parents:[],family:"<Title>",style:"Bold",missing:true}];
  const group={token:"4/20",kind:"face",family:"<Title>",style:"Bold",count:21};
  const reply=(msg,data,canRestore=false)=>post({type:"export-preview",requestId:msg.requestId,nodeId:"root",
    estimate,fonts:{...counts,...data},canRestore});
  const last=()=>messages.at(-1);
  el("previewExport").onclick();
  reply(last(),{});
  el("showFonts").onclick();
  reply(last(),{page:0,pages:4,start:0,rows});
  el("fontNext").onclick();
  reply(last(),{page:1,pages:4,start:20,rows});
  el("fontGroups").onclick();
  assert.equal(last().fontGroups,true);
  assert.equal(last().fontPage,0);
  const first=last();
  const firstPage={page:0,pages:2,start:0,faceCount:21,groups:[{...group,token:"4/0"}]};
  reply(first,firstPage);
  assert.match(el("fontNote").textContent,/21 种/);
  const old=el("sliceList").children[0].children[0];
  assert.equal(old["aria-label"],"查看 1 · <Title> · Bold · 21 层");
  el("fontNext").onclick();
  const second=last();
  assert.equal(second.fontPage,1);
  assert.equal(second.fontGroups,true);
  old.onclick();
  reply(first,firstPage);
  assert.equal(el("sliceList").children.length,0);
  assert.equal(last(),second);
  reply(second,{...firstPage,page:1,start:20,groups:[group,{kind:"mixed",count:2},{kind:"unnamed",count:1},{kind:"unknown",count:1}]});
  assert.match(el("sliceList").textContent,/混合字体中有缺失.*缺失字体名称不可读.*无法确认是否缺失/);
  el("sliceList").children[0].children[0].onclick();
  assert.equal(last().fontPage,0);
  assert.equal(last().fontFilter,group.token);
  assert.equal(last().fontGroups,undefined);
  assert.doesNotMatch(JSON.stringify(last()),/Title|Bold/);
  reply(last(),{page:0,pages:2,start:0,rows,filter:group});
  assert.equal(el("fontFilterName").textContent,"<Title> · Bold");
  assert.equal(el("fontMatchCount").textContent,"21 层");
  assert.equal(el("fontScope").hidden,false);
  el("fontNext").onclick();
  assert.equal(last().fontPage,1);
  assert.equal(last().fontFilter,group.token);
  reply(last(),{page:1,pages:2,start:20,rows,filter:group});
  el("sliceList").children[0].children.at(-1).children[0].onclick();
  assert.equal(last().type,"focus-font");
  assert.equal(last().index,0);
  post({...last(),type:"slice-view",canRestore:true});
  el("sliceRefresh").onclick();
  assert.equal(last().fontFilter,group.token);
  reply(last(),{page:0,pages:1,start:0,rows:[],filter:{...group,count:0}},true);
  assert.equal(el("restoreView").disabled,false);
  assert.match(el("fontNote").textContent,/已无匹配图层/);
  el("fontGroups").onclick();
  assert.equal(last().fontPage,1);
  assert.equal(last().fontFilter,undefined);
  reply(last(),{...firstPage,page:1,start:20});
  el("fontAll").onclick();
  assert.equal(last().fontPage,1);
  assert.equal(last().fontGroups,undefined);
  reply(last(),{page:1,pages:4,start:20,rows});
  assert.equal(el("fontScope").hidden,true);
  assert.equal(el("fontFilterName").title,"");
  el("fontGroups").onclick();
  reply(last(),firstPage);
  el("sliceList").children[0].children[0].onclick();
  const pending=last();
  post({type:"selection",ok:true,nodeType:"FRAME",id:"new",name:"New"});
  reply(pending,{page:0,pages:2,start:0,rows,filter:group});
  assert.equal(el("fontModes").hidden,true);
  assert.equal(el("sliceList").children.length,0);
  assert.equal(el("fontFilterName").textContent,"");
});

test("font groups recover from expired filters and never send a filter to exports or top slices",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"en"}});
  post({type:"selection",ok:true,nodeType:"FRAME",id:"a",name:"A"});
  const group={kind:"mixed",count:1,token:"3/0"};
  const reply=fonts=>post({type:"export-preview",requestId:messages.at(-1).requestId,nodeId:"a",
    estimate:{nodes:1,layers:1,scale:1,reference:false,rgbaBytes:4,largest:{width:1,height:1}},
    fonts:{total:1,missing:1,mixed:1,unknown:0,...fonts}});
  el("previewExport").onclick();
  reply({});
  el("showFonts").onclick();
  reply({start:0,page:0,pages:1,rows:[]});
  el("fontGroups").onclick();
  reply({start:0,page:0,pages:1,faceCount:0,groups:[group]});
  assert.match(el("sliceList").textContent,/Mixed fonts.*1 layer/);
  el("sliceList").children[0].children[0].onclick();
  post({type:"export-preview",requestId:messages.at(-1).requestId,nodeId:"a",error:"expired",canRestore:true});
  assert.equal(el("sliceSummary").textContent,"expired");
  assert.equal(el("fontGroups").disabled,false);
  assert.equal(el("restoreView").disabled,false);
  el("fontGroups").onclick();
  reply({start:0,page:0,pages:1,faceCount:0,groups:[group]});
  el("sliceBack").onclick();
  el("showSlices").onclick();
  assert.equal(el("fontModes").hidden,true);
  assert.ok(messages.at(-1).includeSlices);
  assert.equal(messages.at(-1).fontGroups,undefined);
  el("sliceBack").onclick();
  el("export").click();
  assert.equal(messages.at(-1).type,"export-package");
  assert.equal(messages.at(-1).fontFilter,undefined);
  assert.equal(messages.at(-1).fontGroups,undefined);
});

test("font navigation sends only the current row and keeps restore available after stale refreshes",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"zh"}});
  post({type:"selection",ok:true,nodeType:"FRAME",id:"root",name:"Panel"});
  const estimate={nodes:3,scale:1,reference:true,referenceRgbaBytes:80,rgbaBytes:80,layers:0,largest:{width:5,height:4}};
  const counts={total:2,missing:2,unknown:0,mixed:0};
  const rows=[{name:"Title",parents:["Section"],missing:true},{name:"Label",pathUnavailable:true,missing:true}];
  const reply=(msg,body)=>post({type:"export-preview",requestId:msg.requestId,nodeId:"root",...body});
  el("previewExport").onclick();
  reply(messages.at(-1),{estimate,fonts:counts});
  el("showFonts").onclick();
  const detail=messages.at(-1);
  reply(detail,{estimate,fonts:{...counts,start:0,pages:1,page:0,rows}});
  const [first,invalid]=el("sliceList").children;
  const button=first.children.at(-1).children[0];
  assert.ok(invalid.children.at(-1).children.every(action=>action.disabled));
  assert.match(button["aria-label"],/定位 1.*Title.*Section/);
  button.onclick();
  const move=messages.at(-1);
  assert.deepEqual({...move},{type:"focus-font",nodeId:"root",requestId:detail.requestId,index:0});
  post({...move,type:"slice-view",canRestore:true});
  assert.equal(first["aria-current"],"true");
  assert.equal(el("restoreView").disabled,false);
  el("sliceRefresh").onclick();
  const refresh=messages.at(-1);
  reply(refresh,{error:"busy",canRestore:true});
  button.onclick();
  assert.equal(messages.at(-1),refresh);
  post({...move,type:"slice-view",canRestore:false});
  assert.equal(el("restoreView").disabled,false);
  el("restoreView").onclick();
  assert.equal(messages.at(-1).type,"restore-fonts");
  post({...messages.at(-1),type:"slice-view",canRestore:false});
  assert.equal(el("restoreView").disabled,true);
  el("sliceBack").onclick();
  assert.equal(messages.at(-1).type,"close-fonts");
  assert.equal(el("sliceReport").hidden,true);
});

test("font copy preserves the displayed rank, ignores stale groups and clears manual fallback on page changes",async()=>{
  const {window,messages,element:el,context}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"zh"}});
  post({type:"selection",ok:true,nodeType:"FRAME",id:"root",name:"Panel"});
  const last=()=>messages.at(-1);
  const group={kind:"face",family:"Inter",style:"Bold",count:21,token:"3/0"};
  const rows=[{name:"Title",parents:["Body"],missing:true,family:"Inter",style:"Bold"}];
  const reply=data=>post({type:"export-preview",requestId:last().requestId,nodeId:"root",canRestore:true,
    estimate:{nodes:22,scale:1,reference:true,rgbaBytes:80,layers:0,largest:{width:5,height:4}},
    fonts:{total:21,missing:21,mixed:0,unknown:0,...data}});
  const actions=()=>el("sliceList").children[0].children.at(-1).children;
  const locator="F2U-N-0000-0000-1A2-ABC";
  const complete=req=>post({...req,type:"font-locator",locator});
  el("previewExport").onclick();
  reply({});
  el("showFonts").onclick();
  reply({page:0,pages:2,start:0,rows});
  const old=actions()[1];
  old.onclick();
  const stale=last();
  el("fontGroups").onclick();
  reply({groups:[group],faceCount:1,page:0,pages:1,start:0});
  el("sliceList").children[0].children[0].onclick();
  reply({page:0,pages:2,start:0,filter:group,rows});
  el("fontNext").onclick();
  reply({page:1,pages:2,start:20,filter:group,rows});
  const button=actions()[1];
  assert.match(button["aria-label"],/复制 ID 21 · Title · Body/);
  const before=messages.length;
  old.onclick();
  complete(stale);
  assert.equal(messages.length,before);
  button.onclick();
  const req=last();
  assert.equal(req.type,"copy-font-id");
  assert.equal(req.index,0);
  assert.doesNotMatch(JSON.stringify(req),/Inter|Title|fontFilter|F2U-/);
  post({...req,type:"slice-locator",locator});
  complete({...req,copyId:0});
  assert.ok(!window.copyAttempts);
  complete(req);
  await flush();
  assert.match(el("sliceStatus").textContent,/第 21 项.*手动/);
  assert.equal(el("sliceFallback").value,locator);
  assert.equal(el("restoreView").disabled,false);
  el("fontPrev").onclick();
  assert.equal(el("sliceFallback").value,"");
  assert.ok(el("sliceFallback").hidden);
  reply({page:0,pages:2,start:0,rows,filter:group});
  window.copyAllowed=true;
  actions()[1].onclick();
  complete(last());
  await flush();
  assert.match(el("sliceStatus").textContent,/已复制第 1 项/);
  assert.ok(el("sliceFallback").hidden);
  window.copyAllowed=false;
  let reject;
  context.navigator={clipboard:{writeText:()=>new Promise((resolve,fail)=>{reject=fail;})}};
  actions()[1].onclick();
  complete(last());
  el("fontAll").onclick();
  reply({page:0,pages:2,start:0,rows});
  reject(Error("blocked"));
  await flush();
  assert.equal(el("sliceFallback").value,"");
  assert.doesNotMatch(el("sliceStatus").textContent,/手动/);
  actions()[1].onclick();
  post({...last(),type:"font-locator",error:"identity"});
  assert.match(el("sliceStatus").textContent,/启用文件 ID/);
  actions()[1].onclick();
  const pending=last();
  post({type:"selection",ok:true,nodeType:"FRAME",id:"other",name:"Other"});
  complete(pending);
  assert.equal(window.copyAttempts,3);
  assert.ok(!messages.some(m=>["focus-font","id-enable","allow-edit","allow-export"].includes(m.type)));
});

test("large slices stay local, use plain text and ignore stale reports and navigation replies",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  const select=id=>post({type:"selection",ok:true,nodeType:"FRAME",name:"Container",id});
  post({type:"preferences",value:{lang:"en"}});
  select("root");
  el("previewExport").onclick();
  const first=messages.at(-1);
  assert.equal(first.includeSlices,false);
  const estimate={nodes:5,scale:1,reference:true,referenceRgbaBytes:800,rgbaBytes:1600,layers:2,
    largest:{kind:"reference",width:20,height:10}};
  const rows=[{name:"<img onerror=test>",parents:["<i>Card</i>","Body"],moreParents:true,rgbaBytes:600,width:15,height:10},
    {name:"<img onerror=test>",parents:[],rgbaBytes:200,width:5,height:10}];
  const reply=(request,slices)=>post({type:"export-preview",requestId:request.requestId,nodeId:"root",estimate,slices});
  reply(first);
  assert.equal(el("showSlices").hidden,false);
  el("showSlices").onclick();
  const listReq=messages.at(-1);
  assert.ok(listReq.includeSlices);
  reply(first,rows);
  assert.equal(el("sliceList").children.length,0);
  reply(listReq,rows);
  const entry=el("sliceList").children[0];
  assert.match(entry.textContent,/<img onerror=test>/);
  assert.match(entry.textContent,/Match 1\/2/);
  assert.match(entry.children.at(-1).children[0]["aria-label"],/… › <i>Card<\/i> › Body/);
  assert.match(el("sliceList").children[1].textContent,/Match 2\/2Direct child/);
  assert.match(entry.textContent,/75%/);
  assert.ok(el("home").hidden && el("actions").hidden);
  entry.children.at(-1).children[0].onclick();
  const focus=messages.at(-1);
  assert.equal(focus.type,"focus-slice");
  assert.equal(focus.index,0);
  assert.equal(focus.nodeId,"root");
  post({...focus,type:"slice-view",canRestore:true});
  assert.equal(el("restoreView").disabled,false);
  assert.equal(entry["aria-current"],"true");
  el("sliceRefresh").onclick();
  const refresh=messages.at(-1);
  post({...focus,type:"slice-view",error:"stale"});
  assert.doesNotMatch(el("sliceStatus").textContent,/refresh/);
  reply(refresh,rows);
  el("sliceReport").onkeydown({key:"Escape"});
  assert.equal(messages.at(-1).type,"close-slices");
  assert.ok(el("sliceReport").hidden && !el("actions").hidden && !el("exportPreview").hidden);
  el("showSlices").onclick();
  const stale=messages.at(-1);
  select("new");
  reply(stale,rows);
  assert.ok(el("sliceReport").hidden && el("exportPreview").hidden);
  assert.equal(el("sliceList").children.length,0);
  el("previewExport").onclick();
  post({type:"export-preview",nodeId:"new",requestId:messages.at(-1).requestId,estimate:{...estimate,layers:0}});
  assert.equal(el("showSlices").hidden,true);
  assert.ok(!messages.some(m=>["export-package","agent-command","allow-edit","allow-export"].includes(m.type)));
});

// 用实际面板事件接通预检列表，再模拟沙箱与剪贴板按不同顺序返回。
function openSliceList() {
  const {window,messages,element:el,context}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"en"}});
  post({type:"selection",ok:true,nodeType:"FRAME",name:"Container",id:"root"});
  const estimate={nodes:3,scale:1,reference:false,rgbaBytes:1600,layers:2,
    largest:{kind:"slice",width:20,height:10}};
  const slices=["A","B"].map(name=>({name:"Tile",parents:[name],rgbaBytes:800,width:20,height:10}));
  const populate=()=>post({...messages.at(-1),type:"export-preview",estimate,slices});
  el("previewExport").onclick();
  populate();
  el("showSlices").onclick();
  populate();
  const entry=i=>el("sliceList").children[i];
  const button=(i,action)=>entry(i).children.at(-1).children[action];
  const copy=i=>{
    button(i,1).onclick();
    return messages.at(-1);
  };
  return {window,messages,el,context,post,populate,entry,button,copy};
}

test("copy is bound to one explicit click and keeps the previous locate and restore controls",async()=>{
  const {window,messages,el,post,populate,entry,button,copy}=openSliceList();
  const locator="F2U-N-0000-0000-1A3-ABC";
  button(0,0).onclick();
  post({...messages.at(-1),type:"slice-view",canRestore:true});
  assert.match(button(1,1)["aria-label"],/Copy ID 2 · Tile · B/);
  assert.ok(el("sliceFallback").hidden);
  const req=copy(1);
  assert.equal(req.type,"copy-slice-id");
  assert.equal(req.nodeId,"root");
  assert.equal(req.index,1);
  const result={...req,type:"slice-locator",locator};
  const count=messages.length;
  copy(1);
  assert.equal(messages.length,count);
  for (const change of [{index:0},{copyId:req.copyId-1},{requestId:0},{nodeId:"other"}]) post({...result,...change});
  assert.ok(!window.copyAttempts);
  post(result);
  post(result);
  await flush();
  assert.equal(window.copyAttempts,1);
  assert.equal(el("sliceFallback").hidden,false);
  assert.equal(el("sliceFallback").value,locator);
  assert.match(el("sliceStatus").textContent,/manually/);
  assert.ok(el("home").hidden);
  assert.equal(entry(0)["aria-current"],"true");
  assert.equal(el("restoreView").disabled,false);
  window.copyAllowed=true;
  const retry=copy(1);
  assert.ok(el("sliceFallback").hidden);
  post(result);
  assert.equal(window.copyAttempts,1);
  post({...retry,type:"slice-locator",locator});
  await flush();
  assert.equal(window.copyAttempts,2);
  assert.equal(el("sliceFallback").value,"");
  assert.match(el("sliceStatus").textContent,/Copied layer ID for #2/);
  assert.equal(entry(0)["aria-current"],"true");
  for (const error of ["identity","stale","busy",undefined]) {
    post({...copy(0),type:"slice-locator",error,locator:"1:2"});
    assert.equal(el("sliceStatus")["data-error"],"true");
    if (error==="identity") assert.match(el("sliceStatus").textContent,/enable IDs/);
  }
  const stale=copy(1);
  el("sliceRefresh").onclick();
  populate();
  post({...stale,type:"slice-locator",locator});
  const changed=copy(0);
  post({type:"selection",ok:true,id:"other",name:"Other"});
  post({...changed,type:"slice-locator",locator});
  assert.equal(window.copyAttempts,2);
  assert.ok(el("sliceReport").hidden);
  assert.equal(el("sliceFallback").value,"");
  assert.ok(!messages.some(m=>["export-package","id-enable","allow-edit","allow-export","agent-command"].includes(m.type)));
});

test("a delayed clipboard failure cannot resurrect a closed list or replace a new ID",async()=>{
  const {el,context,post,populate,copy}=openSliceList();
  let reject;
  context.navigator={clipboard:{writeText:()=>new Promise((resolve,fail)=>{reject=fail;})}};
  post({...copy(0),type:"slice-locator",locator:"F2U-N-0000-0000-1A2-ABC"});
  el("sliceBack").onclick();
  assert.ok(el("sliceFallback").hidden);
  assert.equal(el("sliceFallback").value,"");
  el("showSlices").onclick();
  populate();
  context.navigator.clipboard.writeText=async()=>{};
  post({...copy(1),type:"slice-locator",locator:"F2U-N-0000-0000-1A3-ABC"});
  await flush();
  reject(new Error("denied"));
  await flush();
  assert.ok(el("sliceFallback").hidden);
  assert.equal(el("sliceFallback").value,"");
  assert.match(el("sliceStatus").textContent,/Copied layer ID for #2/);
});

test("omit the reference without changing scale, independent layers, metadata or starting an export",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"en"}});
  post({type:"selection",ok:true,nodeType:"FRAME",id:"one",name:"Demo"});
  el("mode").value="markedThenAuto";
  el("containerStrategy").value="independent";
  el("backdrop").value="separate";
  el("includeComponents").checked=true;
  el("scale").value="2";
  const reply=(reference,layers=5)=>post({type:"export-preview",requestId:messages.at(-1).requestId,nodeId:"one",
    estimate:{reference,layers,nodes:8,scale:2,rgbaBytes:reference?5242880:1048576,
      referenceRgbaBytes:reference?4194304:0,largest:{width:1024,height:1024}}});
  el("previewExport").onclick();
  reply(true);
  assert.equal(el("toggleReference").hidden,false);
  assert.match(el("toggleReference").textContent,/Slices only.*1.0 MiB/);
  el("toggleReference").onclick();
  const slices=messages.at(-1);
  assert.equal(slices.type,"preview-export");
  assert.equal(slices.mode,"noReference");
  assert.equal(slices.scale,2);
  assert.equal(slices.containerStrategy,"independent");
  assert.equal(el("containerStrategy").disabled,false);
  reply(false);
  assert.match(el("previewSummary").textContent,/No reference/);
  el("toggleReference").onclick();
  assert.equal(messages.at(-1).mode,"markedThenAuto");
  reply(true,0);
  assert.equal(el("toggleReference").hidden,true);
  for (const mode of ["autoOnly","markedOnly","referenceOnly"]) {
    el("mode").value=mode;
    el("mode").onchange();
    reply(true);
    assert.ok(el("toggleReference").hidden);
  }
  assert.ok(!messages.some(m=>m.type==="export-package"));
  el("mode").value="noReference";
  el("mode").onchange();
  el("export").click();
  const actual=messages.at(-1);
  assert.equal(actual.type,"export-package");
  assert.equal(actual.mode,"noReference");
  assert.equal(actual.containerStrategy,"independent");
  assert.equal(actual.backdrop,"separate");
  assert.equal(actual.scale,2);
  assert.equal(actual.includeComponents,true);
});

test("cleanup warnings survive cancellation, disconnect, language changes and the mini result timeout",async()=>{
  for (const reason of ["manual","agent","lost"]) {
    const replies=[];
    let poll;
    const ui=openUi(async(url,options)=>{
      if (url.includes("/poll")) return new Promise(resolve=>{poll=resolve;});
      if (url.includes("/result")) replies.push(JSON.parse(options.body));
      return {ok:true,json:async()=>({})};
    });
    const el=ui.element,post=pluginMessage=>ui.window.onmessage({data:{pluginMessage}});
    post({type:"preferences",value:{lang:"en"}});
    post({type:"file-info",index:{fileId:"f",currentPageId:"p",pages:[{pageId:"p",sourceId:"page"}]}});
    post({type:"selection",ok:true,id:"frame"});
    const manual=reason==="manual";
    if (manual) el("export").click();
    else {
      ui.restore();
      await flush();
      poll({status:200,json:async()=>({command:{type:"export-screen",requestId:"cleanup"}})});
      await flush();
    }
    const requestId=manual?ui.messages.at(-1).requestId:"cleanup";
    const args=manual?ui.messages.at(-1):ui.messages.find(m=>m.command?.requestId===requestId).command;
    assert.equal(args.renderTiming,true);
    const wait={type:"export-wait",requestId,agent:!manual,phase:"render",index:1,startedAt:Date.now()-2300,sequence:1};
    post(wait);
    assert.match(el("status").textContent,/Rendering PNG 1/);
    if (reason==="lost") poll({status:503});
    else el("cancelExport").onclick();
    await flush();
    post({...wait,phase:"cleanup",sequence:2,cancelled:true});
    assert.equal(el("status").textContent,"Removing copies");
    const expired=[...ui.timers].at(-1);
    const error="Temporary layer cleanup unconfirmed. Check IDs 2:7, 2:8 before retrying.";
    post({type:manual?"error":"agent-result",requestId,ok:false,cancelled:true,error,message:error,cleanupIds:["2:7","2:8"]});
    await flush();
    assert.equal(replies.length,reason==="agent"?1:0);
    if (replies.length) {
      assert.equal(replies[0].ok,false);
      assert.equal(replies[0].error,error);
      assert.ok(!replies[0].result);
    }
    assert.ok(el("deliveryStats").hidden && el("cancelExport").hidden);
    assert.match(el("status").textContent,/Cleanup.*2:7, 2:8/);
    assert.equal(el("status")["data-cleanup"],"true");
    expired();
    assert.match(el("status").textContent,/Cleanup.*2:7, 2:8/);
    el("language").click();
    assert.match(el("status").textContent,/临时图层.*2:7, 2:8/);
    if (reason!=="lost") {
      for (const fn of [...ui.timers]) fn();
      assert.equal(el("home")["data-export"],"result");
    }
    post({type:"file-info",index:{fileId:"f",currentPageId:"q",pages:[]}});
    assert.equal(el("home")["data-export"],undefined);
    assert.equal(el("status")["data-cleanup"],undefined);
    assert.equal(el("status").textContent,"");
  }
});

test("elapsed time follows the native call through cancellation and late ticks cannot overwrite retry or encoding",()=>{
  for (const lang of ["zh","en"]) {
    const {window,messages,element:el,context,timers}=openUi(()=>assert.fail("offline"));
    let now=61750;
    context.Date={now:()=>now};
    const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
    post({type:"preferences",value:{lang}});
    post({type:"selection",ok:true,id:"frame",name:"Test"});
    el("export").click();
    const {requestId}=messages.at(-1);
    const wait={type:"export-wait",requestId,agent:false,sequence:1,phase:"render",index:2,startedAt:1000};
    post({...wait,agent:true});
    post({...wait,requestId:"stale"});
    assert.equal(el("progress").value,0);
    post(wait);
    assert.match(el("status").textContent,/PNG 2/);
    assert.equal(el("progress").value,undefined);
    assert.match(el("exportStats").textContent,/1:00$/);
    const count=messages.length;
    const tick=[...timers].at(-1);
    now+=5250;
    tick();
    assert.match(el("exportStats").textContent,/1:06$/);
    assert.equal(messages.length,count);
    el("cancelExport").onclick();
    el("cancelExport").onclick();
    assert.match(el("status").textContent,/等待渲染结束|Waiting for Figma/);
    assert.equal(messages.filter(m=>m.type==="cancel-export").length,1);
    now+=1010;
    const cancelled=[...timers].at(-1);
    cancelled();
    assert.match(el("exportStats").textContent,/1:07$/);
    post({...wait,sequence:2,phase:"end",renderMs:66500});
    post({...wait,sequence:3,phase:"cleanup",startedAt:now});
    post({...wait,sequence:2,phase:"end"});
    cancelled();
    assert.match(el("status").textContent,/清理临时图层|Removing copies/);
    assert.match(el("exportStats").textContent,/0:00$/);
    const cleanup=[...timers].at(-1);
    post({type:"error",requestId,cancelled:true});
    assert.match(el("status").textContent,/1:06.*(已取消|cancelled)/);
    el("export").click();
    const retry={...wait,requestId:messages.at(-1).requestId,index:1,startedAt:now};
    post(retry);
    post({...wait,sequence:4,phase:"end"});
    cleanup();
    assert.match(el("status").textContent,/PNG 1/);
    const delayed=[...timers].at(-1);
    post({...retry,sequence:2,phase:"end"});
    post({type:"export-images",requestId:retry.requestId,agent:false,turn:1,offset:0,data:"AAAA",
      encoding:{index:1,bytes:3,total:6}});
    post(retry);
    delayed();
    assert.equal(el("progress").value,.5);
    assert.match(el("status").textContent,/PNG 1 · 50%/);
    assert.ok(!timers.has(delayed) && !timers.has(cleanup));
    el("cancelExport").onclick();
    post({type:"error",requestId:retry.requestId,cancelled:true});
    assert.doesNotMatch(el("status").textContent,/1:06/);
  }
});

test("the panel acknowledges only its active render and never resumes a stopped job",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"selection",ok:true,id:"1",nodeType:"FRAME",name:"Demo"});
  el("export").click();
  const {requestId,panelReady}=messages.at(-1);
  assert.ok(panelReady);
  const check={type:"export-checkpoint",requestId,agent:false,turn:1};
  post({...check,agent:true});
  post({...check,requestId:"stale"});
  post(check);
  assert.deepEqual({...messages.at(-1)},{...check,type:"continue-export"});
  el("cancelExport").onclick();
  post({...check,turn:2});
  assert.equal(messages.filter(m=>m.type==="continue-export").length,1);
});

test("manual cancellation suppresses late download and isolates retry progress",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"en"}});
  post({type:"selection",ok:true,id:"1",nodeType:"FRAME",name:"Demo"});
  el("export").click();
  const {nodeId,requestId}=messages.at(-1);
  assert.equal(nodeId,"1");
  post({type:"progress",requestId,value:0.45,pngBytes:2097152,assets:3});
  assert.match(el("exportStats").textContent,/45%.*3.*2.0 MiB/);
  el("cancelExport").onclick();
  assert.equal(messages.at(-1).requestId,requestId);
  assert.equal(messages.at(-1).type,"cancel-export");
  assert.ok(el("cancelExport").disabled && el("export").disabled);
  post({type:"done",requestId});
  assert.match(el("status").textContent,/cancelled/);
  el("export").click();
  const retry=messages.at(-1).requestId;
  assert.notEqual(retry,requestId);
  post({type:"progress",requestId,value:0.99});
  post({type:"error",requestId,message:"stale"});
  assert.equal(el("progress").value,0);
  assert.equal(el("cancelExport").hidden,false);
  post({type:"error",requestId:retry,message:"failed"});
  assert.equal(el("status").textContent,"failed");
  assert.equal(el("export").disabled,false);
});

test("packing a download stays cancellable, clears on page change and permits one fresh download",async()=>{
  for (const changePage of [false,true]) {
    const {window,messages,element:el,timers,context}=openUi(()=>assert.fail("offline"));
    const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
    const downloads=[],revoked=[];
    context.URL={createObjectURL(blob){downloads.push(blob);return "temporary";},revokeObjectURL:url=>revoked.push(url)};
    context.document.body.appendChild=()=>{};
    context.document.createElement=()=>({click(){},remove(){}});
    post({type:"preferences",value:{lang:"en"}});
    post({type:"selection",ok:true,id:"root",name:"模拟"});
    el("export").click();
    const pkg={design:{selectedNodeName:"示例"},assets:[{dataBase64:"A".repeat(5*1024*1024)}]};
    const done={type:"done",requestId:messages.at(-1).requestId,package:pkg};
    post(done);
    post(done);
    assert.match(el("status").textContent,/Packing/);
    assert.equal(el("cancelExport").hidden,false);
    if (changePage) post({type:"file-info",index:{currentPageId:"next",fileKey:"file",pages:[]}});
    else el("cancelExport").onclick();
    assert.ok(!messages.some(m=>m.type==="cancel-export"));
    for (const fn of [...timers]) fn();
    await flush();
    assert.equal(downloads.length,0);
    assert.match(el("status").textContent,/cancelled/);
    el("export").click();
    const retry=messages.at(-1).requestId;
    post(done);
    post({...done,requestId:retry});
    for (const fn of [...timers]) fn();
    await flush();
    assert.equal(downloads.length,1);
    assert.equal(downloads[0].type,"application/json");
    assert.equal(await downloads[0].text(),JSON.stringify(pkg));
    for (const fn of [...timers]) fn();
    assert.deepEqual(revoked,["temporary"]);
  }
});

test("local render results follow language, selection, retry and cancellation without leaking the previous layer",async()=>{
  const {window,messages,context,element:el,timers}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  const selection={type:"selection",ok:true,id:"frame",name:"Root"};
  const slowest={rootId:"frame",kind:"replacement",ms:3205,index:2,parents:["Group"],moreParents:true,
    owner:{id:"1:2",name:"<b>Target</b>"},source:{id:"1:3",name:"Source image"}};
  const downloads=[];
  context.URL={createObjectURL(blob){downloads.push(blob);return "mock";},revokeObjectURL(){}};
  context.document.body.appendChild=()=>{};
  context.document.createElement=()=>({click(){},remove(){}});
  post({type:"preferences",value:{lang:"en"}});
  post(selection);
  function start() {
    el("export").click();
    assert.ok(el("slowest").hidden);
    return messages.at(-1).requestId;
  }
  const done={type:"done",requestId:start(),slowest,package:{design:{selectedNodeName:"Root"},assets:[]}};
  post(done);
  await flush();
  assert.equal(downloads.length,1);
  assert.ok(!(await downloads[0].text()).includes("Source image"));
  assert.equal(el("slowest").hidden,false);
  assert.match(el("slowest").title,/PNG 2.*3205 ms.*Group.*Target.*1:2.*Source image.*1:3/s);
  assert.equal(el("slowName").textContent,"<b>Target</b>");
  assert.equal(el("slowName").children.length,0);
  assert.equal(el("slowId").textContent,"#1:2");
  assert.equal(el("slowTime").textContent,"Slowest 0:03");
  assert.equal(el("slowKind").textContent,"Replacement");
  const expired=[...timers].at(-1);
  el("language").click();
  post(selection);
  assert.equal(el("slowKind").textContent,"替换图");
  assert.match(el("slowPath").textContent,/素材 Source image/);
  post({...selection,id:"other"});
  post(selection);
  assert.ok(el("slowest").hidden);
  assert.equal(el("slowest").title,"");
  assert.equal(el("slowName").textContent,"");
  for (const change of ["during","wrongRoot","none"]) {
    const requestId=start();
    expired();
    assert.equal(el("home")["data-export"],"active");
    post(done);
    if (change==="during") post({...selection,invalidateReport:true});
    el("cancelExport").onclick();
    post({type:"error",cancelled:true,requestId,slowest:{...slowest,kind:"slice",source:null,
      rootId:change==="wrongRoot"?"other":"frame",ms:0}});
    assert.equal(el("slowest").hidden,change!=="none");
    assert.ok(el("deliveryStats").hidden);
    assert.match(el("status").textContent,/已取消/);
  }
  assert.equal(el("slowTime").textContent,"最慢 <1 ms");
  assert.equal(el("slowKind").textContent,"切图");
  assert.ok(!el("slowest").title.includes("Source image"));
  post({type:"file-info",index:{fileId:"f",currentPageId:"next",pages:[]}});
  assert.ok(el("slowest").hidden && !el("slowest").title);
  assert.equal(el("home")["data-export"],undefined);
  assert.equal(downloads.length,1);
});

test("render controls match replies to each click and keep restore available after a stale layer",()=>{
  const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"en"}});
  post({type:"selection",ok:true,id:"frame",name:"Home"});
  const result=viewId=>{
    el("export").click();
    const {requestId}=messages.at(-1);
    const slowest={viewId,rootId:"frame",index:2,kind:"state",ms:50,parents:[],
      owner:{id:"owner",name:"Layer"},source:{id:"source",name:"Active"}};
    post({type:"error",cancelled:true,requestId,slowest});
  };
  const count=()=>messages.filter(m=>m.type==="render-view").length;
  const reply=(turn,extra={})=>post({type:"render-view-result",viewId:3,turn,canRestore:true,...extra});
  result(3);
  const owner=el("slowOwner"),source=el("slowSource"),restore=el("slowRestore");
  assert.equal(owner.textContent,"Locate layer");
  assert.ok(!el("slowControls").hidden && !source.hidden && restore.disabled);
  el("mini").onclick();
  owner.onclick();
  assert.equal(count(),0);
  el("mini").onclick();
  owner.onclick();
  source.onclick();
  assert.equal(count(),1);
  assert.deepEqual({...messages.at(-1)},{type:"render-view",viewId:3,turn:1,action:"owner"});
  reply(1,{viewId:2});
  reply(2);
  assert.ok(restore.disabled && owner.disabled && source.disabled);
  reply(1);
  assert.equal(owner["aria-current"],"true");
  assert.equal(restore.disabled,false);
  source.onclick();
  reply(1,{canRestore:false});
  assert.ok(owner.disabled);
  reply(2,{error:"source"});
  assert.ok(source.disabled && !owner.disabled && !restore.disabled);
  el("language").click();
  assert.equal(source.textContent,"定位素材");
  assert.match(el("slowNotice").textContent,/素材已变化/);
  owner.onclick();
  reply(3,{error:"owner"});
  assert.ok(source.disabled && owner.disabled && !restore.disabled);
  restore.onclick();
  assert.equal(messages.at(-1).action,"restore");
  reply(4,{canRestore:false});
  assert.match(el("slowNotice").textContent,/原稿已变化/);
  assert.ok(restore.disabled && owner.disabled);
  result(4);
  owner.onclick();
  reply(1);
  assert.ok(owner.disabled);
  reply(1,{viewId:4,canRestore:false,error:"busy"});
  assert.ok(!owner.disabled && !source.disabled && restore.disabled);
  source.onclick();
  post({type:"selection",ok:true,id:"other",name:"Other"});
  reply(2,{viewId:4});
  assert.equal(el("slowControls").hidden,true);
  const sent=count();
  restore.onclick();
  assert.equal(count(),sent);
});

test("download details retain byte counts and translated warnings without carrying old sizes into a retry",async()=>{
  const {window,messages,context,element:el}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  let bytes;
  context.URL={createObjectURL(blob){bytes=blob.size;return "mock";},revokeObjectURL(){}};
  context.document.body.appendChild=()=>{};
  context.document.createElement=()=>({click(){},remove(){}});
  post({type:"preferences",value:{lang:"en"}});
  post({type:"selection",ok:true,id:"root",name:"Synthetic"});
  el("export").click();
  const requestId=messages.at(-1).requestId;
  // 最长单图可能早于最后一次渲染，时间只保存在交付提示中。
  const wait={type:"export-wait",requestId,agent:false,startedAt:Date.now()-4000};
  post({...wait,sequence:1,phase:"render",index:1});
  post({...wait,sequence:2,phase:"end",renderMs:3200});
  post({...wait,sequence:3,phase:"render",index:1});
  post({...wait,sequence:4,phase:"end",renderMs:1030});
  post({type:"progress",requestId,assets:1,pngBytes:3,value:0.95});
  const pkg={design:{selectedNodeName:"界🌟"},assets:[{dataBase64:"abcd"}],
    designSystem:{variables:[],styles:[{unresolved:true}],collections:[],usages:[]},
    components:{definitions:[],usages:[{propertiesUnavailable:true}]},prototype:{reactions:[{}]}};
  post({type:"done",requestId,package:pkg});
  await flush();
  assert.equal(el("deliveryStats").hidden,false);
  assert.equal(bytes,Buffer.byteLength(JSON.stringify(pkg)));
  assert.equal(el("deliveryVolume").textContent,"File "+bytes+" B");
  assert.equal(el("deliveryLimit").textContent,"");
  assert.equal(el("deliveryPng").textContent,"PNG × 1 · 3 B");
  assert.match(el("status").textContent,/Longest render 0:03/);
  assert.match(el("status").textContent,/Variables 0.*Styles 1.*unavailable.*definitions 0.*incomplete.*Reactions 1/);
  el("language").click();
  assert.equal(el("deliveryVolume").textContent,"文件 "+bytes+" B");
  assert.match(el("status").textContent,/最长渲染 0:03/);
  assert.match(el("status").textContent,/已下载.*变量 0.*样式 1.*不可用.*定义 0.*不完整.*原型交互 1/);
  assert.ok(!el("deliveryStats").title.includes("界"));
  el("export").click();
  assert.ok(el("deliveryStats").hidden);
  assert.equal(el("deliveryStats").title,"");
  assert.equal(el("deliveryVolume").textContent,"");
});

test("AI packing sends a Blob, enforces UTF-8 bytes and suppresses stopped or disconnected uploads",async()=>{
  for (const reason of ["success","split","unicode","cancel","lost","revoke","remote"]) {
    const bodies=[];
    let poll,first=true;
    const ui=openUi(async(url,options)=>{
      if (url.includes("/poll")) {
        if (!first) return new Promise(resolve=>{poll=resolve;});
        first=false;
        return {status:200,json:async()=>({command:{type:"export-screen",requestId:"large",payload:{nodeId:"mock"}}})};
      }
      if (url.includes("/result")) {
        assert.equal(options.headers["Content-Type"],reason==="split"?ASSET_TRANSFER:"application/json");
        bodies.push(options.body);
      }
      // 旧服务不声明能力，仍然使用原有的整包 JSON。
      return {ok:true,json:async()=>({maxBodyBytes:reason==="unicode"?1024:8*1024*1024,
        assetTransfer:reason==="success"?undefined:ASSET_TRANSFER})};
    });
    const el=ui.element,post=pluginMessage=>ui.window.onmessage({data:{pluginMessage}});
    post({type:"preferences",value:{lang:"en"}});
    ui.restore();
    await flush();
    const pkg={design:{selectedNodeName:"界".repeat(400)},assets:[{dataBase64:"A".repeat(reason==="unicode"?16:5*1024*1024)}]};
    const slowest={rootId:"mock",index:1,kind:"state",ms:121,parents:[],pageName:"Page B",owner:{id:"1:4",name:"Owner"},
      source:{id:"1:5",name:"Private image name"}};
    const result={type:"agent-result",requestId:"large",ok:true,slowest,result:{package:pkg,nodeId:"mock"}};
    post({type:"agent-progress",requestId:"large",value:0.95,assets:1,pngBytes:3932160});
    post(result);
    if (reason!=="unicode") {
      post(result);
      assert.match(el("status").textContent,/Packing/);
      assert.equal(bodies.length,0);
      if (reason==="cancel") el("cancelExport").onclick();
      if (reason==="revoke") el("allowExport").onchange();
      if (reason==="lost") poll({status:503});
      if (reason==="remote") poll({status:200,json:async()=>({command:{type:"cancel-export",payload:{requestId:"large"}}})});
      await flush();
      for (const fn of [...ui.timers]) fn();
    }
    await flush();
    assert.equal(el("export").hidden,false,reason);
    assert.equal(bodies.length,reason==="lost"?0:1,reason);
    const success=["success","split"].includes(reason);
    assert.equal(el("deliveryStats").hidden,!success,reason);
    if (success) {
      assert.equal(el("slowKind").textContent,"State");
      assert.match(el("slowPath").textContent,/Private image name.*Page B/);
      assert.equal(el("slowTime").textContent,"Slowest 121 ms");
      assert.ok(!(await bodies[0].text()).includes("Private image name"));
      assert.equal(el("deliveryVolume").textContent,"Upload 5.0 MiB");
      assert.equal(el("deliveryLimit").textContent,"Limit 8.0 MiB");
      assert.equal(el("deliveryPng").textContent,"PNG × 1 · 3.8 MiB");
      assert.ok(el("deliveryStats").title.includes(bodies[0].size.toLocaleString("en")));
      assert.ok(el("deliveryStats").title.includes("8,388,608 bytes"));
      post({type:"file-info",index:{currentPageId:"next",fileKey:"other",pages:[]}});
      assert.ok(el("deliveryStats").hidden);
      assert.ok(el("slowest").hidden && !el("slowest").title);
    }
    if (reason==="split") {
      assert.equal(bodies[0].type,ASSET_TRANSFER);
      const reader=new AssetReceiver(8*1024*1024,bodies[0].size);
      reader.push(Buffer.from(await bodies[0].arrayBuffer()));
      assert.deepEqual(reader.finish().result,result.result);
    } else if (reason==="success") {
      assert.ok(bodies[0] instanceof Blob);
      const data=JSON.parse(await bodies[0].text());
      assert.deepEqual(data.result,result.result);
      assert.equal(data.requestId,"large");
    } else if (reason!=="lost") {
      const data=JSON.parse(bodies[0]);
      assert.ok(!data.ok && !data.result && bodies[0].length<512);
      assert.match(data.error,reason==="unicode"?/too large/:/cancelled/);
    }
  }
});

test("AI export panel handles lost polls, targeted stop, revoked access, upload abort and size failures",async()=>{
  for (const reason of ["lost","stop","revoke","abort","oversize","413","success"]) {
    let poll, first=true, upload;
    const requests=[];
    const ui=openUi(async(url,options)=>{
      if (url.includes("/poll")) {
        if (!first) return new Promise(resolve=>{poll=resolve;});
        first=false;
        return {status:200,json:async()=>({command:{type:"export-screen",requestId:"job"}})};
      }
      if (url.includes("/result")) {
        // 在读取 Blob 前先注册中断监听，覆盖实际请求已发出的断线。
        requests.push(options.body instanceof Blob ? options.body : JSON.parse(options.body));
        if (reason==="413") return {status:413,ok:false};
        if (reason==="abort") {
          upload=options.signal;
          return new Promise((_,reject)=>upload.addEventListener("abort",()=>reject(new Error("aborted"))));
        }
      }
      return {ok:true,json:async()=>({maxBodyBytes:512})};
    });
    const el=ui.element, post=pluginMessage=>ui.window.onmessage({data:{pluginMessage}});
    post({type:"preferences",value:{lang:"en"}});
    // 收到首个 AI 请求时已经自动进入迷你窗，失联与超限也需要就地反馈。
    post({type:"file-info",index:{fileId:"f",currentPageId:"p",pages:[{pageId:"p",sourceId:"page"}]}});
    ui.restore();
    await flush();
    assert.equal(ui.messages.at(-1).command.maxBodyBytes,512);
    assert.equal(ui.messages.at(-1).command.panelReady,true);
    assert.equal(el("mini").textContent,"Expand");
    assert.equal(el("home")["data-export"],"active");
    assert.equal(el("cancelExport").hidden,false);
    if (reason==="lost") poll({status:503});
    if (reason==="stop") poll({status:200,json:async()=>({command:{type:"cancel-export",payload:{requestId:"job"}}})});
    if (reason==="revoke") {
      el("allowExport").checked=false;
      el("allowExport").onchange();
    }
    await flush();
    post({type:"agent-result",requestId:"job",ok:true,result:{package:{
      assets:[{dataBase64:"p".repeat(reason==="oversize"?640:40)}]}}});
    if (reason==="abort") {
      await flush();
      assert.ok(upload && !upload.aborted);
      poll({status:503});
      await flush();
      assert.ok(upload.aborted);
    }
    await flush();
    if (reason==="lost") {
      assert.equal(requests.length,0);
      assert.ok(ui.messages.some(m=>m.type==="reset-access"));
    } else if (["stop","revoke","oversize"].includes(reason)) {
      assert.equal(requests[0].ok,false);
      assert.equal(requests[0].result,undefined);
    }
    const status=el("status").textContent;
    assert.equal(el("deliveryStats").hidden,reason!=="success",reason);
    assert.equal(el("home")["data-export"],"result",reason);
    assert.match(status,reason==="success"?/sent to/:reason==="abort"?/unconfirmed/:
      ["oversize","413"].includes(reason)?/too large/:/cancelled/);
    assert.equal(el("export").hidden,false);
  }
});

test("a pending upload shows its total without claiming progress, aborts once and ignores late receipts",async()=>{
  for (const reason of ["button","page","revoke","remote","retry","success"]) {
    let poll, upload, respond, transfers=0, reports=0;
    const notices=[];
    const ui=openUi(async(url,options)=>{
      if (url.includes("/poll")) return new Promise(resolve=>{poll=command=>resolve({status:200,json:async()=>({command})});});
      if (url.includes("/progress")) reports++;
      if (url.includes("/result")) {
        if (options.body instanceof Blob) {
          transfers++;
          upload={url,...options};
          // 模拟停止与回执交错。底层即使在 abort 后仍返回成功，面板也不能显示已交付。
          return new Promise(resolve=>{respond=resolve;});
        }
        notices.push({url,...options});
        return {status:409,ok:false};
      }
      return {ok:true,json:async()=>({assetTransfer:ASSET_TRANSFER,maxBodyBytes:8*1024*1024})};
    });
    const el=ui.element, post=pluginMessage=>ui.window.onmessage({data:{pluginMessage}});
    post({type:"preferences",value:{lang:"en"}});
    post({type:"file-info",index:{fileId:"f",currentPageId:"p",pages:[{pageId:"p",sourceId:"page"}]}});
    ui.restore();
    await flush();
    const requestId="upload +&";
    poll({type:"export-screen",requestId});
    await flush();
    post({type:"agent-progress",requestId,value:0.95,assets:1,pngBytes:786432});
    const result={package:{assets:[{dataBase64:"A".repeat(1024*1024)}]}};
    post({type:"agent-result",requestId,ok:true,result});
    await flush();
    assert.equal(upload.body.type,ASSET_TRANSFER);
    assert.equal(el("progress").value,undefined);
    assert.match(el("progress")["aria-label"],/awaiting receipt/);
    assert.equal(el("exportStats").textContent,"Request 1.0 MiB · Limit 8.0 MiB");
    assert.ok(el("exportStats").title.includes(upload.body.size.toLocaleString("en")));
    assert.ok(el("deliveryStats").hidden);
    const button=el("cancelExport");
    assert.ok(!button.hidden && !button.disabled);
    assert.equal(button.textContent,"Stop upload");
    post({type:"agent-progress",requestId,value:1,message:"done"});
    assert.equal(reports,1);
    post({type:"preferences",value:{lang:"zh"}});
    assert.equal(button.textContent,"停止上传");
    assert.match(el("status").textContent,/等待确认/);
    assert.match(el("exportStats").textContent,/请求体.*上限/);
    if (reason==="success") {
      respond({status:200,ok:true});
      await flush();
      assert.ok(!el("deliveryStats").hidden && button.hidden);
      assert.equal(notices.length,0);
      continue;
    }
    if (reason==="page") post({type:"file-info",index:{fileId:"f",currentPageId:"other",pages:[]}});
    else if (reason==="revoke") el("allowExport").onchange();
    else if (reason==="remote") poll({type:"cancel-export",payload:{requestId}});
    else button.onclick();
    await flush();
    assert.ok(upload.signal.aborted && button.disabled,reason);
    button.onclick();
    assert.equal(notices.length,1);
    const [notice]=notices;
    assert.equal(notice.url,upload.url);
    assert.equal(notice.headers.Authorization,upload.headers.Authorization);
    assert.equal(notice.headers["Content-Type"],"application/json");
    const body=JSON.parse(notice.body);
    assert.equal(body.requestId,requestId);
    assert.equal(body.clientId,new URL(upload.url).searchParams.get("clientId"));
    assert.ok(body.ok===false && !body.result && notice.body.length<512);
    assert.ok(!ui.messages.some(m=>m.type==="cancel-export"));
    if (reason==="retry") {
      poll({type:"export-screen",requestId:"new"});
      await flush();
      respond({status:413,ok:false});
      await flush();
      post({type:"agent-result",requestId,ok:true,result});
      await flush();
      assert.equal(transfers,1);
      assert.equal(el("home")["data-export"],"active");
      assert.ok(!button.disabled && !button.hidden && !button.title);
      assert.equal(el("progress").value,0);
      assert.equal(el("exportStats").title,"");
      assert.doesNotMatch(el("bridgeLog").textContent,/超限/);
      continue;
    }
    respond({status:200,ok:true});
    await flush();
    assert.match(el("status").textContent,/未确认交付/);
    assert.ok(el("deliveryStats").hidden && button.hidden && el("exportStats").hidden);
    el("language").click();
    assert.match(el("status").textContent,/unconfirmed/);
  }
});

test("an AI export cannot take over a manual download while the panel is packing",async()=>{
  let poll;
  const replies=[];
  const ui=openUi(async(url,options)=>{
    if (url.includes("/poll")) return new Promise(resolve=>{poll=command=>resolve({status:200,json:async()=>({command})});});
    if (url.includes("/result")) replies.push(JSON.parse(options.body));
    return {ok:true,json:async()=>({})};
  });
  const el=ui.element,post=pluginMessage=>ui.window.onmessage({data:{pluginMessage}});
  ui.restore();
  await flush();
  post({type:"selection",ok:true,id:"frame"});
  el("export").click();
  const requestId=ui.messages.at(-1).requestId;
  post({type:"done",requestId,package:{assets:[{dataBase64:"A".repeat(5*1024*1024)}]}});
  assert.match(el("status").textContent,/Packing/);
  poll({type:"export-screen",requestId:"other"});
  await flush();
  assert.equal(replies.length,1);
  assert.equal(replies[0].requestId,"other");
  assert.equal(replies[0].ok,false);
  assert.match(replies[0].error,/busy/);
  assert.ok(!ui.messages.some(m=>m.type==="agent-command"));
  assert.match(el("status").textContent,/Packing/);
  el("cancelExport").onclick();
  for (const fn of [...ui.timers]) fn();
  await flush();
  assert.match(el("status").textContent,/cancelled/);
});

test("manual export keeps access separate and disables irrelevant reference options", () => {
  const ui=openUi(async()=>({ok:true})), el=ui.element;
  const post=pluginMessage=>ui.window.onmessage({data:{pluginMessage}});
  post({type:"preferences",value:{lang:"en"}});
  post({type:"selection",ok:true,nodeType:"FRAME",name:"Card",id:"1:2"});
  assert.equal(el("selection").textContent,"Card");
  assert.equal(el("selectionType").textContent,"FRAME");
  el("mode").value="referenceOnly";
  el("mode").onchange();
  assert.ok(el("backdrop").disabled && el("containerStrategy").disabled);
  assert.equal(el("includeDesignSystem").disabled,false);
  el("mode").value="markedThenAuto";
  el("backdrop").value="separate";
  el("backdrop").onchange();
  assert.equal(el("backdrop").disabled,false);
  assert.equal(el("containerStrategy").disabled,false);
  post({type:"access",exportAllowed:true,editNodeId:"1:2"});
  assert.match(el("compactAccess").textContent,/Export.*Edit/);
  post({type:"access",exportAllowed:false,editNodeId:""});
  assert.equal(el("compactAccess").textContent,"");
  el("containerStrategy").value="independent";
  el("includeDesignSystem").checked=true;
  el("includeComponents").checked=true;
  el("includePrototype").checked=true;
  el("export").click();
  assert.equal(ui.messages.at(-1).includePrototype,true);
  assert.equal(el("includePrototype").disabled,true);
  assert.equal(ui.messages.at(-1).includeComponents,true);
  assert.equal(el("includeComponents").disabled,true);
  assert.equal(ui.messages.at(-1).includeDesignSystem,true);
  assert.equal(el("includeDesignSystem").disabled,true);
  assert.equal(ui.messages.at(-1).containerStrategy,"independent");
  assert.equal(ui.messages.at(-1).backdrop,"separate");
  assert.equal(el("backdrop").disabled,true);
  assert.ok(!ui.messages.some(m=>m.type==="allow-edit"||m.type==="allow-export"));
});
