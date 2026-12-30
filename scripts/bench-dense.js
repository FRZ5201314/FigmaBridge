import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { panelImages, runPanelExport, verifyPanelBody } from "./bench-panel.js";

// 使用同一组高频小图。每轮仅切换面板能力，真实 JSON 及分离请求都要逐张读回。
const file=fileURLToPath(import.meta.url);
if (process.argv[2]==="sample") {
  const [, , ,route,mode]=process.argv;
  const pngs=panelImages(8,8);
  const images=Array.from({length:9999},(_,i)=>pngs[i%pngs.length]);
  const {stats,body,status}=await runPanelExport(images,route,true,0,undefined,{
    legacy:mode==="previous",stopRow:mode==="stop"?2:undefined
  });
  // 快速完成的切图不应逐张发送渲染等待消息。
  assert.equal(stats.waits,0);
  if (mode==="stop") {
    assert.ok(!(body instanceof Blob) && stats.rows===2 && stats.stopMs!==null,status);
  } else await verifyPanelBody(body,route,images);
  console.log(JSON.stringify(stats));
} else {
  const results=[];
  for (const route of ["manual","split"]) for (const mode of ["previous","current","stop"]) {
    const samples=Array.from({length:3},()=>JSON.parse(execFileSync(process.execPath,
      ["--expose-gc",file,"sample",route,mode],{encoding:"utf8",timeout:60000})));
    const median=key=>samples[0][key]===null ? null :
      Number(samples.map(s=>s[key]).sort((a,b)=>a-b)[1].toFixed(1));
    results.push({route,mode,ms:median("ms"),peakMiB:median("peak"),cloneMs:median("cloneMs"),
      maxCloneMs:median("maxCloneMs"),rows:median("rows"),rowMs:median("rowMs"),
      packingMs:median("packingMs"),stopMs:median("stopMs")});
  }
  console.table(results);
}
