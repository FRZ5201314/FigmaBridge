import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { PNG } from "pngjs";

// 固定像素，预先编码 PNG。模拟快速完成的渲染，保留真实 Base64 编码和插件组包过程。
function bitmap(side,seed) {
  const png = new PNG({width:side,height:side});
  for (let i=0;i<png.data.length;i++) {
    seed = (Math.imul(seed,1664525)+1013904223)>>>0;
    png.data[i] = seed>>>24;
  }
  return PNG.sync.write(png);
}

/** 用独立进程执行编译后的插件脚本，通过下一轮事件循环发送面板取消消息。 */
async function measure(count,side,phase,pool) {
  // 两种场景都预建同样多的位图，区别仅在于连续切图是否重复。
  const images = Array.from({length:32},(_,i)=>bitmap(side,56+i));
  let renders=0, encoded=0, queuedAt, handledAt, pending, result;
  const page = {type:"PAGE",id:"0:1",name:"Demo",children:[],selection:[]};
  const bounds = {x:0,y:0,width:side*100,height:side*100};
  const root = {type:"FRAME",id:"1:1",name:"Root",parent:page,absoluteBoundingBox:bounds};
  page.children.push(root);
  function queueStop() {
    queuedAt = performance.now();
    pending = new Promise(resolve=>setImmediate(()=>{
      handledAt = performance.now();
      figma.ui.onmessage({type:"cancel-export",requestId:"dense",agent:true});
      resolve();
    }));
  }
  async function render() {
    renders++;
    if ((phase==="render" && renders===1) || (phase==="middle" && renders===Math.ceil(count/2))) queueStop();
    return images[(renders-1)%pool];
  }
  root.children = Array.from({length:count},(_,i)=>({
    type:"RECTANGLE",id:"2:"+i,name:"Tile "+i,parent:root,opacity:1,exportAsync:render,
    absoluteBoundingBox:{x:i%100*side,y:Math.floor(i/100)*side,width:side,height:side}
  }));
  const figma = {root:{children:[page]},currentPage:page,fileKey:"demo",mixed:Symbol("mixed"),
    ui:{postMessage(message) {
      // 面板回应和停止请求使用相同队列，按发出顺序处理。
      if (message.type==="export-checkpoint")
        setImmediate(()=>figma.ui.onmessage({...message,type:"continue-export"}));
      if (phase==="assemble" && message.type==="agent-progress" && message.value===0.95) queueStop();
      if (message.type==="agent-result") result=message;
    }},showUI(){},on(){},getNodeByIdAsync:async id=>id===root.id?root:null,
    base64Encode(bytes){encoded++;return bytes.toString("base64");}};
  const context = vm.createContext({figma,__html__:"",setTimeout,clearTimeout});
  vm.runInContext(fs.readFileSync(new URL("../dist/code.js",import.meta.url),"utf8"),context);
  figma.ui.onmessage({type:"allow-export",enabled:true});
  global.gc();
  const rss = process.resourceUsage().maxRSS, heap = process.memoryUsage().heapUsed, start = performance.now();
  await context.handleAgentCommand("dense",{type:"export-screen",panelReady:true,payload:{
    pageId:page.id,nodeId:root.id,options:{mode:"noReference"}}});
  const end = performance.now(), peakMiB = (process.resourceUsage().maxRSS-rss)/1024;
  // 旧版本可能直到整包交付后才收到停止消息，记录这种情况，不能将它统计为快速取消。
  await pending;
  global.gc();
  const heapMiB = (process.memoryUsage().heapUsed-heap)/1048576;
  assert.equal(context.activeExport,null);
  assert.equal(context.agentBusy,false);
  if (phase!=="complete") assert.ok(pending);
  if (result.ok) {
    const {assets,design} = result.result.package;
    assert.equal(assets.length,count);
    assert.equal(design.layers.length,count);
    const expected = images.map(png=>png.toString("base64"));
    for (let i=0;i<count;i++) {
      assert.equal(assets[i].path,design.layers[i].image);
      assert.ok(assets[i].dataBase64===expected[i%pool],"PNG content mismatch");
    }
  } else assert.ok(result.cancelled && !result.result,result.error);
  return {ms:end-start,peakMiB,heapMiB,renders,encoded,cancelled:!!result.cancelled,
    queueMs:pending ? handledAt-queuedAt : null,stopMs:result.cancelled ? end-queuedAt : null};
}

if (process.argv[2]==="sample") {
  const [count,side,phase,pool] = process.argv.slice(3);
  console.log(JSON.stringify(await measure(Number(count),Number(side),phase,Number(pool))));
} else {
  const rows = [], file = fileURLToPath(import.meta.url);
  for (const [count,side,pool] of [[2048,64,32],[9999,8,32],[2048,64,4]]) {
    for (const phase of pool===4 ? ["complete"] : ["complete","render","middle","assemble"]) {
      const samples = Array.from({length:3},()=>JSON.parse(execFileSync(process.execPath,
        ["--expose-gc",file,"sample",String(count),String(side),phase,String(pool)],{encoding:"utf8",timeout:60000})));
      const median = key=>samples.some(s=>s[key]===null) ? null :
        Number(samples.map(s=>s[key]).sort((a,b)=>a-b)[1].toFixed(1));
      if (samples.some(s=>s.cancelled!==(phase!=="complete"))) process.exitCode=1;
      rows.push({count,side,pool,phase,stops:samples.filter(s=>s.cancelled).length,
        renders:median("renders"),encoded:median("encoded"),ms:median("ms"),queueMs:median("queueMs"),
        stopMs:median("stopMs"),peakMiB:median("peakMiB"),heapMiB:median("heapMiB")});
    }
  }
  console.table(rows);
}
