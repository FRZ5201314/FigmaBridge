import assert from "node:assert/strict";
import test from "node:test";
import { panelImages, runPanelExport, verifyPanelBody } from "../scripts/bench-panel.js";
import { openUi } from "../scripts/panel-vm.js";

const tiny=panelImages(8,8);
const icons=Array.from({length:1025},(_,i)=>tiny[i%8]);
const mixed=icons.slice();
// 大图位于开头、中间和末尾，核对小图组两侧的字节偏移和逗号。
const large=panelImages(3,240);
for (const [i,pos] of [0,513,1024].entries()) mixed[pos]=large[i];

/** 除导出时间外逐字节比较，涵盖字段顺序和非 ASCII 转义。 */
async function compare(images,route,options={}) {
  let expected,summary;
  for (const legacy of [true,false]) {
    const {stats,body,status}=await runPanelExport(images,route,true,0,undefined,{...options,legacy});
    assert.ok(legacy ? stats.rows===0 : stats.rows>0);
    const pkg=await verifyPanelBody(body,route,images);
    pkg.exportedAt="fixed";
    if (legacy) {
      expected=JSON.stringify(pkg);
      summary=status;
    } else {
      assert.ok(JSON.stringify(pkg)===expected);
      assert.equal(status,summary);
    }
  }
  return summary;
}

test("mixed small image runs preserve v1 bytes, old JSON and split uploads",async()=>{
  for (const route of ["manual","json","split"]) await compare(mixed,route);
  const json=await runPanelExport(mixed,"json",true);
  const fallback=await runPanelExport(mixed,"split",true,0,json.body.size);
  await verifyPanelBody(fallback.body,"json",mixed);
  const rejected=await runPanelExport(mixed,"split",true,0,json.body.size-1);
  assert.equal(JSON.parse(rejected.body).ok,false);
});

test("batched metadata preserves wide rows, Unicode, unresolved styles and optional download counts",async()=>{
  const status=await compare(icons,"manual",{
    exportOptions:{includeComponents:true,includeDesignSystem:true,includePrototype:true},
    configure(root) {
      for (const [i,node] of root.children.entries()) {
        node.fillStyleId="unavailable";
        node.reactions=[{actions:[{type:"BACK"}],trigger:{type:"ON_CLICK"}}];
        node.name+="🌍 \"\n\t"+(i===511 ? "界".repeat(270000) : "");
      }
    }
  });
  assert.match(status,/Styles 1.*unavailable.*definitions 0.*Reactions 1025/);
});

test("queued cancellation while transferring metadata cannot deliver an otherwise complete package",async()=>{
  for (const route of ["manual","split"]) {
    const {stats,status,body}=await runPanelExport(mixed,route,true,0,undefined,{stopRow:2});
    assert.equal(stats.renders,mixed.length);
    assert.equal(stats.rows,2);
    assert.match(status,/cancelled/i);
    if (route==="manual") assert.equal(body,undefined);
    else assert.ok(!JSON.parse(body).ok && body.length<512);
  }
});

test("split header fallback counts UTF-8 metadata bytes across all batches",async()=>{
  // 字符数量低于 8 MiB，但清单编码为 UTF-8 后超过分离请求首行上限。
  const options={configure(root){
    for (const node of root.children) node.name="界".repeat(1400);
  }};
  const {body}=await runPanelExport(mixed,"split",true,0,undefined,options);
  assert.equal(body.type,"application/json");
  const pkg=await verifyPanelBody(body,"json",mixed);
  assert.equal(pkg.nodes.at(-1).name,"界".repeat(1400));
});

test("stopping during a small-image Blob read does not trigger a late download",async()=>{
  const {window,context,messages,element}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  let finishRead,downloads=0;
  context.Blob=class extends Blob {
    slice(start,end) {
      return {text:()=>new Promise(resolve=>{finishRead=()=>resolve("A".repeat(end-start));})};
    }
  };
  context.URL={createObjectURL(){downloads++;return "mock";},revokeObjectURL(){}};
  post({type:"selection",id:"a",ok:true,name:"Test"});
  element("export").click();
  const requestId=messages.at(-1).requestId;
  post({type:"export-images",requestId,agent:false,turn:1,offset:0,data:"A".repeat(1024*1024)});
  const json=JSON.stringify(Array.from({length:512},()=>({dataBase64:1024})));
  for (let i=0;i<2;i++) post({type:"export-rows",requestId,agent:false,turn:i+2,
    field:"assets",offset:i*512,count:512,json});
  post({type:"done",requestId,imageBytes:1024*1024,package:{assets:1024}});
  assert.match(element("status").textContent,/Packing small/);
  element("cancelExport").onclick();
  finishRead();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(downloads,0);
  assert.match(element("status").textContent,/cancelled/);
});

test("the panel rejects gaps, malformed arrays and unmatched final counts, and isolates a retry",async()=>{
  const {window,context,messages,element}=openUi(()=>assert.fail("offline"));
  const post=pluginMessage=>window.onmessage({data:{pluginMessage}});
  post({type:"selection",id:"a",ok:true,name:"Test"});
  let blob;
  context.URL={createObjectURL(value){blob=value;return "test";},revokeObjectURL(){}};
  context.document.body.appendChild=()=>{};
  context.document.createElement=()=>({click(){},remove(){}});
  for (const fault of [{offset:2},{count:2},{json:"[1]\n"},{json:"[1],[2]"},
    {field:"__proto__"},{field:"design.unknown"},{json:'{"n":1}'},null]) {
    element("export").click();
    const {requestId}=messages.at(-1);
    const batch={type:"export-rows",agent:false,requestId,turn:1,field:"nodes",offset:0,count:1,json:"[1]"};
    post({...batch,agent:true});
    post({...batch,requestId:"old"});
    assert.equal(messages.at(-1).type,"export-package");
    post({...batch,...fault});
    assert.equal(messages.at(-1).received,fault ? -1 : 1);
    if (!fault) {
      const n=messages.length;
      post(batch);
      assert.equal(messages.length,n);
    }
    post({type:"done",requestId,package:{nodes:2,assets:[{dataBase64:"abcd"}]}});
    assert.match(element("status").textContent,/Metadata transfer failed/);
    assert.equal(blob,undefined);
  }
  element("export").click();
  const requestId=messages.at(-1).requestId;
  const pkg={nodes:[],assets:[{dataBase64:"abcd"}]};
  post({type:"done",requestId,package:pkg});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await blob.text(),JSON.stringify(pkg));
});
