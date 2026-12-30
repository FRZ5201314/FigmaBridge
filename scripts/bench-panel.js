import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { PNG } from "pngjs";
import { ASSET_TRANSFER } from "../src/package-json.js";
import { AssetReceiver } from "../src/asset-receiver.js";
import { validateDesign } from "../src/protocol.js";
import { openUi } from "./panel-vm.js";

const MiB = 1024*1024;
const code = fs.readFileSync(new URL("../dist/code.js",import.meta.url),"utf8");

/** 预制各不相同的合成 PNG，渲染耗时不计入传输对照。 */
export function panelImages(count,side) {
  let seed = 57;
  return Array.from({length:count},()=>{
    const png = new PNG({width:side,height:side});
    for (let i=0;i<png.data.length;i++) {
      seed = (Math.imul(seed,1664525)+1013904223)>>>0;
      png.data[i] = seed>>>24;
    }
    return PNG.sync.write(png);
  });
}

/** 连接编译后的两个入口。异步复制消息，禁止真实下载和网络连接。 */
export async function runPanelExport(images,route,batches,stopAt=0,limit=256*MiB,options={}) {
  const agent = route!=="manual";
  let polled = false, body, renders = 0, turns = 0, largest = 0, received = 0, stopTime;
  let cloneMs=0,maxCloneMs=0,finishAt,startedRows,rows=0,waits=0;
  const ui = openUi(async(url,options)=>{
    if (url.includes("/poll")) {
      if (polled) return new Promise(()=>{});
      polled = true;
      return {status:200,json:async()=>({command:{type:"export-screen",requestId:"test",
        payload:{nodeId:"1:1",pageId:"0:1",options:{mode:"noReference"}}}})};
    }
    if (url.includes("/result")) body = options.body;
    return {ok:true,json:async()=>({maxBodyBytes:limit,assetTransfer:route==="split" ? ASSET_TRANSFER : undefined})};
  });
  // 会话 ID 的随机长度会干扰请求额度边界对照。
  vm.runInContext('bridgeState.clientId = "synthetic"',ui.context);
  ui.context.URL = {createObjectURL(blob){body=blob;return "test";},revokeObjectURL(){}};
  ui.context.document.body.appendChild = ()=>{};
  const create = ui.context.document.createElement;
  ui.context.document.createElement = tag=>tag==="a" ? {click(){},remove(){}} : create();
  ui.context.setTimeout = (fn,ms)=>ms ? null : setImmediate(fn);
  const page = {type:"PAGE",id:"0:1",name:"Page",children:[],selection:[]};
  const side = images.reduce((size,png)=>Math.max(size,png.readUInt32BE(16),png.readUInt32BE(20)),1);
  const root = {type:"FRAME",id:"1:1",name:"测试🌿",parent:page,
    absoluteBoundingBox:{x:0,y:0,width:32*side,height:Math.ceil(images.length/32)*side}};
  page.children = page.selection = [root];
  root.children = images.map((png,i)=>({
    type:"RECTANGLE",id:"2:"+i,name:"图片 "+i,parent:root,opacity:1,
    // 保留节点本身的宽高，让大图经过与桌面相同的等待提示和确认流程。
    width:png.readUInt32BE(16),height:png.readUInt32BE(20),
    exportAsync:async()=>{ renders++; return png; },
    absoluteBoundingBox:{x:i%32*side,y:Math.floor(i/32)*side,width:png.readUInt32BE(16),height:png.readUInt32BE(20)}
  }));
  options.configure?.(root);
  const post = message=>ui.window.onmessage({data:{pluginMessage:message}});
  const figma = {root:{children:[page]},currentPage:page,fileKey:"demo",mixed:Symbol("mixed"),
    showUI(){},on(){},getNodeByIdAsync:async id=>id===root.id?root:null,
    base64Encode:options.encode || (bytes=>bytes.toString("base64")),ui:{postMessage(message) {
      // 分开记录最后一次交付、分批消息复制和面板打包，不把读回验证计入耗时。
      const t0 = performance.now();
      const copy = structuredClone(message);
      const elapsed = performance.now()-t0;
      cloneMs += elapsed;
      maxCloneMs = Math.max(maxCloneMs,elapsed);
      if (copy.type==="export-wait" && copy.phase==="render") waits++;
      if (copy.type==="export-rows") {
        startedRows ??= t0;
        rows++;
      }
      if (copy.type==="done" || copy.type==="agent-result") finishAt=performance.now();
      if (copy.type==="export-images") {
        if (!turns) options.firstBatch?.();
        assert.equal(copy.offset,received);
        received += copy.data.length;
        largest = Math.max(largest,copy.data.length);
        turns++;
      }
      setImmediate(()=>{
        if ((copy.type==="export-images" && turns===stopAt) ||
            (copy.type==="export-rows" && rows===options.stopRow)) {
          stopTime = performance.now();
          ui.element("cancelExport").onclick();
        }
        post(copy);
      });
    }}};
  const sandbox = vm.createContext({figma,__html__:"",setTimeout,clearTimeout});
  vm.runInContext(code,sandbox);
  await new Promise(resolve=>setImmediate(resolve));
  if (agent) figma.ui.onmessage({type:"allow-export",enabled:true});
  ui.context.parent.postMessage = ({pluginMessage})=>{
    const message = structuredClone(pluginMessage);
    if (message.type==="export-package" || message.command?.type==="export-screen") {
      const args = message.command || message;
      assert.equal(args.imageBatches,true);
      assert.equal(args.renderTiming,true);
      if (!batches) delete args.renderTiming;
      if (!batches) delete args.imageBatches;
      if (!batches || options.legacy) delete args.rowBatches;
      Object.assign(message.command ? args.payload.options : args,options.exportOptions);
    }
    setImmediate(()=>figma.ui.onmessage(message));
  };
  ui.element("mode").value = "noReference";
  ui.element("scale").value = "1";
  global.gc?.();
  const rss = process.memoryUsage.rss(), start = performance.now();
  let maxRss = rss;
  if (agent) ui.restore();
  else ui.element("export").click();
  do {
    await new Promise(resolve=>setImmediate(resolve));
    maxRss = Math.max(maxRss,process.memoryUsage.rss());
    if (performance.now()-start>15000) throw new Error("Panel timeout: "+ui.element("status").textContent);
  } while (ui.element("export").hidden || (agent && !polled));
  const end = performance.now(), peak = (maxRss-rss)/MiB;
  assert.equal(sandbox.activeExport,null);
  const status = ui.element("status").textContent;
  return {body,status,stats:{ms:end-start,peak,renders,turns,largest,received,rows,waits,cloneMs,maxCloneMs,
    packingMs:finishAt ? end-finishAt : 0, rowMs:finishAt && startedRows ? finishAt-startedRows : 0,
    stopMs:stopTime===undefined ? null : end-stopTime}};
}

/** 峰值采样结束后逐张核对图片、引用和顺序，不把读回完整包算入基准。 */
export async function verifyPanelBody(body,route,images) {
  assert.ok(body instanceof Blob);
  let pkg;
  if (route==="split") {
    assert.equal(body.type,ASSET_TRANSFER);
    const reader = new AssetReceiver(256*MiB,body.size);
    reader.push(Buffer.from(await body.arrayBuffer()));
    pkg = reader.finish().result.package;
  } else {
    assert.equal(body.type,"application/json");
    const text = await body.text(), data = JSON.parse(text);
    assert.ok(JSON.stringify(data)===text);
    pkg = route==="manual" ? data : data.result.package;
  }
  validateDesign(pkg);
  assert.equal(pkg.assets.length,images.length);
  for (const [i,asset] of pkg.assets.entries()) {
    assert.equal(asset.path,pkg.design.layers[i].image);
    assert.ok(asset.dataBase64===images[i].toString("base64"),"PNG mismatch "+i);
  }
  return pkg;
}

const file = fileURLToPath(import.meta.url);
if (process.argv[1]===file && process.argv[2]==="sample") {
  const [, , ,route,mode,prepared] = process.argv;
  const images = [];
  if (prepared) {
    const source=fs.readFileSync(0);
    for (let i=0;i<source.length;) {
      const size=source.readUInt32BE(i);
      images.push(source.subarray(i+4,i+4+size));
      i+=4+size;
    }
    assert.equal(images.length,1024);
  } else images.push(...panelImages(1024,96));
  const {body,stats,status} = await runPanelExport(images,route,mode!=="whole",mode==="stop" ? 8 : 0);
  if (mode==="stop") {
    assert.ok(!(body instanceof Blob) && stats.turns===8 && stats.renders<images.length,status);
  } else await verifyPanelBody(body,route,images);
  console.log(JSON.stringify(stats));
} else if (process.argv[1]===file) {
  const rows = [];
  // 仅父进程生成 PNG，隔离编码器的临时分配和垃圾回收，所有子进程读取相同的输入。
  const input=Buffer.concat(panelImages(1024,96).flatMap(png=>{
    const length=Buffer.alloc(4);
    length.writeUInt32BE(png.length);
    return [length,png];
  }));
  for (const route of ["manual","split"]) for (const mode of ["whole","batches","stop"]) {
    const samples = Array.from({length:3},()=>JSON.parse(execFileSync(process.execPath,
      ["--expose-gc",file,"sample",route,mode,"stdin"],{input,encoding:"utf8",timeout:60000})));
    const median = key=>samples[0][key]===null ? null :
      Number(samples.map(s=>s[key]).sort((a,b)=>a-b)[1].toFixed(1));
    rows.push({route,mode,renders:median("renders"),turns:median("turns"),ms:median("ms"),
      peakMiB:median("peak"),stopMs:median("stopMs")});
  }
  console.table(rows);
}
