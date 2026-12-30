import assert from "node:assert/strict";
import test from "node:test";
import { openUi } from "../scripts/panel-vm.js";
import { panelImages, runPanelExport, verifyPanelBody } from "../scripts/bench-panel.js";
import { validateDesign } from "../src/protocol.js";

const MiB = 1024*1024;
// 首图跨过两个分界，后续图片共用批次，末批不足 1 MiB。
const images = [...panelImages(1,644),...panelImages(18,106)];
const bytes = images.reduce((sum,png)=>sum+Math.ceil(png.length/3)*4,0);
// 首图的整段独立确认，尾段与后续图标一起按 1 MiB 合并。
const segments=Math.floor(images[0].length/(384*1024));
const expectedTurns=segments+Math.ceil((bytes-segments*MiB/2)/MiB);

test("sandbox batches preserve all PNGs and v1 JSON through download, old and new services",async()=>{
  for (const route of ["manual","json","split"]) {
    let previous;
    for (const batches of [false,true]) {
      const {body,stats}=await runPanelExport(images,route,batches);
      assert.equal(stats.turns,batches ? expectedTurns : 0);
      assert.equal(stats.largest,batches ? MiB : 0);
      assert.equal(stats.received,batches ? bytes : 0);
      const pkg=await verifyPanelBody(body,route,images);
      pkg.exportedAt="fixed";
      if (batches) assert.ok(JSON.stringify(pkg)===previous);
      else previous=JSON.stringify(pkg);
      // 只有沙箱能识别已传出的对象，普通 v1 校验仍然拒绝长度占位。
      pkg.assets[0].dataBase64=pkg.assets[0].dataBase64.length;
      assert.throws(()=>validateDesign(pkg),/PNG asset/);
    }
  }
});

test("small packages stay inline and split headers over budget fall back to exact-size JSON",async()=>{
  const small=await runPanelExport(images.slice(1,4),"manual",true);
  assert.equal(small.stats.turns,0);
  await verifyPanelBody(small.body,"manual",images.slice(1,4));
  // 以实际请求为准测试 UTF-8 额度。大图的十进制长度比 JSON 中的两个引号占用更多字节。
  const {body}=await runPanelExport(images,"json",true);
  const fallback=await runPanelExport(images,"split",true,0,body.size);
  await verifyPanelBody(fallback.body,"json",images);
  const over=await runPanelExport(images,"split",true,0,body.size-1);
  assert.equal(JSON.parse(over.body).ok,false);
  assert.ok(over.body.length<512);
});

test("stopping during a multi-batch PNG prevents later renders, download and upload",async()=>{
  for (const route of ["manual","split"]) {
    const sizes=[];
    const {body,status,stats}=await runPanelExport(images,route,true,2,undefined,{
      encode(bytes){sizes.push(bytes.length);return bytes.toString("base64");}
    });
    assert.match(status,/cancelled/i);
    assert.equal(stats.renders,1);
    assert.equal(stats.turns,2);
    assert.deepEqual(sizes,[384*1024,384*1024]);
    if (route==="manual") assert.equal(body,undefined);
    else {
      assert.ok(body.length<512);
      assert.equal(JSON.parse(body).ok,false);
    }
  }
});

test("a large PNG stops at the first encoder failure, releases the panel and never uploads a partial image",async()=>{
  for (const reason of ["throw","length","signature","limit"]) {
    let calls=0;
    const {body,stats}=await runPanelExport(images,"split",true,0,reason==="limit"?MiB:undefined,{
      encode(bytes) {
        calls++;
        if (reason==="signature") return "A".repeat(MiB/2);
        if (calls===2) {
          if (reason==="throw") throw new Error("Encoder failed");
          return "AAAA";
        }
        return bytes.toString("base64");
      }
    });
    const failure=JSON.parse(body);
    assert.ok(!failure.ok && !failure.result && body.length<512);
    assert.equal(stats.renders,1);
    assert.equal(calls,reason==="limit"?0:reason==="signature"?1:2);
    assert.equal(stats.turns,calls===2?1:0);
  }
});

test("encoding progress uses raw PNG bytes and returns to overall progress after a segment",()=>{
  for (const lang of ["zh","en"]) {
    const {window,messages,element:el}=openUi(()=>assert.fail("offline"));
    const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
    post({type:"preferences",value:{lang}});
    post({type:"selection",ok:true,id:"r",name:"Test"});
    el("export").click();
    const requestId=messages.at(-1).requestId;
    const batch={type:"export-images",requestId,agent:false,turn:1,offset:0,data:"A".repeat(MiB/2),
      encoding:{index:2,bytes:384*1024,total:3*MiB}};
    post(batch);
    assert.equal(messages.at(-1).received,MiB/2);
    assert.equal(el("progress").value,0.125);
    assert.match(el("status").textContent,/PNG 2 · 12%/);
    assert.equal(el("exportStats").textContent,"384 KiB / 3.0 MiB");
    post({type:"progress",requestId,assets:2,pngBytes:4*MiB,value:0.7,message:"Next"});
    assert.equal(el("progress").value,0.7);
    assert.match(el("progress")["aria-label"],/预计导出进度|Estimated export progress/);
    assert.match(el("exportStats").textContent,/70% · PNG × 2 · 4.0 MiB/);
    post({...batch,turn:2,offset:MiB/2});
    el("cancelExport").onclick();
    assert.match(el("status").textContent,/停止编码|Stopping encoding/);
    assert.equal(messages.at(-1).type,"cancel-export");
  }
});

test("many tiny staged images can stop packing below the 4 MiB byte threshold",async()=>{
  const {messages,window,element,context,timers}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"selection",ok:true,id:"r",name:"Dense"});
  context.URL={createObjectURL(){assert.fail("no download");}};
  element("export").click();
  const {requestId}=messages.at(-1);
  post({type:"export-images",requestId,agent:false,turn:1,offset:0,data:"A".repeat(MiB)});
  post({type:"done",requestId,imageBytes:MiB,package:{
    assets:Array.from({length:1024},(_,i)=>({path:"layers/"+i+".png",dataBase64:1024}))}});
  assert.match(element("status").textContent,/Packing/);
  element("cancelExport").onclick();
  for (const fn of [...timers]) fn();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(element("status").textContent,/cancelled/);
  assert.equal(element("export").hidden,false);
});

test("the panel refuses missing batches, invalid JSON bytes, duplicate turns and stale transfers",()=>{
  const {messages,window,element,context}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"selection",ok:true,id:"r",name:"Demo"});
  context.URL={createObjectURL(){assert.fail("no download");}};
  for (const fault of ["gap","oversize","invalid","missing","length","stale","allocation"]) {
    element("export").click();
    const {requestId}=messages.at(-1);
    const batch={type:"export-images",requestId,agent:false,turn:1,offset:0,data:"abcd"};
    post({...batch,requestId:"old"});
    post({...batch,agent:true});
    assert.equal(messages.at(-1).type,"export-package");
    if (fault==="gap") batch.offset=4;
    if (fault==="oversize") batch.data="A".repeat(MiB+4);
    if (fault==="invalid") batch.data='a"bc';
    if (fault==="allocation") context.Blob=class {constructor(){throw new Error("test");}};
    if (fault!=="missing") {
      post(batch);
      assert.equal(messages.at(-1).received,["stale","length"].includes(fault)?4:-1);
      if (fault==="stale") {
        const count=messages.length;
        post(batch);
        assert.equal(messages.length,count);
      }
    }
    post({type:"done",requestId,imageBytes:fault==="stale"?8:4,package:{assets:[{dataBase64:8}]}});
    assert.match(element("status").textContent,/transfer failed/);
    assert.equal(element("export").hidden,false);
  }
});
