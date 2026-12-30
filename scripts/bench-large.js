import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { panelImages, runPanelExport, verifyPanelBody } from "./bench-panel.js";

// 子进程先接收已渲染的 PNG，再对沙箱编码、面板接收和打包采样。读回校验在采样结束后执行。
const file=fileURLToPath(import.meta.url);
if (process.argv[2]==="sample") {
  const [, , ,route,mode]=process.argv;
  const png=fs.readFileSync(0);
  let calls=0,raw=0,longest=0,maxInput=0,start,firstMs,initialRss,firstMiB;
  const {stats,body,status}=await runPanelExport([png],route,true,mode==="stop"?1:0,undefined,{
    encode(bytes) {
      if (!calls) {
        start=performance.now();
        initialRss=process.memoryUsage.rss();
      }
      calls++;
      raw+=bytes.length;
      maxInput=Math.max(maxInput,bytes.length);
      const t0=performance.now();
      const text=bytes.toString("base64");
      longest=Math.max(longest,performance.now()-t0);
      return text;
    },
    firstBatch() {
      firstMs=performance.now()-start;
      firstMiB=(process.memoryUsage.rss()-initialRss)/1048576;
    }
  });
  // 大图在原生调用前通知面板，编码开始前的确认不能触发二次渲染。
  assert.equal(stats.waits,1);
  assert.equal(stats.renders,1);
  if (mode==="stop") {
    assert.ok(!(body instanceof Blob) && stats.turns===1 && stats.stopMs!==null,status);
    if (route!=="manual") assert.equal(JSON.parse(body).ok,false);
  } else {
    await verifyPanelBody(body,route,[png]);
    assert.equal(raw,png.length);
  }
  console.log(JSON.stringify({...stats,calls,raw,maxInput,longest,firstMs,firstMiB}));
} else {
  // 同一张不易压缩的大图，分别测试手动下载与分离上传，保留两条路径的第一批中止对照。
  const [input]=panelImages(1,3072);
  console.log("PNG bytes",input.length);
  const rows=[];
  for (const route of ["manual","split"]) for (const mode of ["complete","stop"]) {
    const samples=Array.from({length:3},()=>JSON.parse(execFileSync(process.execPath,
      ["--expose-gc",file,"sample",route,mode],{input,encoding:"utf8",timeout:60000})));
    const median=key=>Number(samples.map(s=>s[key]).sort((a,b)=>a-b)[1].toFixed(2));
    rows.push({route,mode,calls:median("calls"),raw:median("raw"),maxInput:median("maxInput"),
      maxEncodeMs:median("longest"),firstMs:median("firstMs"),firstMiB:median("firstMiB"),
      ms:median("ms"),peakMiB:median("peak")});
  }
  console.table(rows);
}
